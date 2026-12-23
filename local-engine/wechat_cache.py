# -*- coding: utf-8 -*-
"""微信解密缓存治理（Relation 编写，GPL-3.0）。

微信读取会在 ``%LOCALAPPDATA%\\Relation\\wechat-cache\\<账号>`` 留下解密后的
SQLite 副本（.db / -wal / -shm），体积较大且含明文。本模块只做三件事：

* ``cleanup_stale``：删除超过阈值的旧账号缓存，当前仍在使用的缓存保留；
* ``purge_account`` / ``purge_all``：账号删除或“删除全部数据”时按需清理；
* ``harden_dir``：尽量把缓存目录 ACL 收敛到当前用户。

安全约定：
* 删除前先确认目录中没有进程占用（.db / -wal / -shm 可独占打开），
  再通过 rename 原子抢占目录后删除；占用或失败都直接跳过；
* 日志/返回值只包含数量，不输出账号标识、完整目录或聊天内容；
* 不接触微信原始目录，也不参与密钥提取与数据库解密。
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import re
import shutil
import subprocess
import sys
import time
import uuid

CACHE_MARKER = ".relation-cache.json"
ACCOUNT_RE = re.compile(r"^[A-Za-z0-9_-]{1,100}$")
PENDING_PREFIX = ".pending-delete-"

# Windows CreateFileW 参数；仅用于“文件是否可独占打开”的探测。
GENERIC_READ = 0x80000000
OPEN_EXISTING = 3
FILE_ATTRIBUTE_NORMAL = 0x80
CREATE_NO_WINDOW = 0x08000000
ERROR_FILE_NOT_FOUND = 2
ERROR_PATH_NOT_FOUND = 3

_IS_WINDOWS = sys.platform == "win32"
_CreateFileW = None
_CloseHandle = None
_INVALID_HANDLE = None

if _IS_WINDOWS:
    try:
        from ctypes import wintypes

        _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        _CreateFileW = _kernel32.CreateFileW
        _CreateFileW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.c_void_p,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        ]
        _CreateFileW.restype = wintypes.HANDLE
        _CloseHandle = _kernel32.CloseHandle
        _CloseHandle.argtypes = [wintypes.HANDLE]
        _CloseHandle.restype = wintypes.BOOL
        _INVALID_HANDLE = ctypes.c_void_p(-1).value
    except Exception:  # noqa: BLE001 - 探测能力缺失时退化为 rename 检查
        _CreateFileW = None
        _CloseHandle = None


def default_root() -> str:
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "Relation", "wechat-cache")


def _is_safe_name(name: str) -> bool:
    return bool(name) and ACCOUNT_RE.fullmatch(name) is not None


# ---------------------------------------------------------------- ACL
def harden_dir(path: str) -> bool:
    """把目录 ACL 收敛到当前用户；失败不致命，只返回是否执行成功。"""
    if not _IS_WINDOWS:
        return False
    try:
        os.makedirs(path, exist_ok=True)
    except OSError:
        return False
    user = (os.environ.get("USERNAME") or "").strip()
    domain = (os.environ.get("USERDOMAIN") or "").strip()
    if not user:
        return False
    principal = "%s\\%s" % (domain, user) if domain else user
    try:
        subprocess.run(
            ["icacls", path, "/inheritance:r", "/grant:r", "%s:(OI)(CI)F" % principal],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=8,
            creationflags=CREATE_NO_WINDOW,
            check=False,
        )
        return True
    except (OSError, subprocess.SubprocessError):
        return False


# ------------------------------------------------------------ 占用探测
def _exclusive_open_ok(path: str) -> bool:
    """尝试以不共享方式打开文件：成功表示当前没有其它进程占用。"""
    if not _IS_WINDOWS or _CreateFileW is None:
        # 非 Windows 无法用共享模式探测，交由 rename 检查兜底。
        return True
    try:
        handle = _CreateFileW(
            path,
            GENERIC_READ,
            0,
            None,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            None,
        )
    except Exception:  # noqa: BLE001
        return False
    if not handle or handle == _INVALID_HANDLE:
        error = ctypes.get_last_error()
        if error in (ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND):
            return True
        return False
    try:
        _CloseHandle(handle)
    except Exception:  # noqa: BLE001
        pass
    return True


def _is_idle(path: str) -> bool:
    """目录内没有数据库/WAL/SHM 被占用时才返回 True。"""
    try:
        if os.path.islink(path) or not os.path.isdir(path):
            return False
        for dirpath, _dirnames, filenames in os.walk(path):
            for name in filenames:
                if name.endswith((".db", ".db-wal", ".db-shm", "-wal", "-shm")):
                    if not _exclusive_open_ok(os.path.join(dirpath, name)):
                        return False
    except OSError:
        return False
    return True


# ------------------------------------------------------------ 时间判断
def _last_used(path: str) -> float:
    """取目录、文件与缓存标记中的最新时间，作为“最近使用”近似值。"""
    latest = 0.0
    try:
        latest = os.path.getmtime(path)
    except OSError:
        pass
    marker = os.path.join(path, CACHE_MARKER)
    try:
        with open(marker, encoding="utf-8") as handle:
            data = json.load(handle)
        latest = max(latest, float(data.get("at") or 0))
    except (OSError, ValueError, TypeError):
        pass
    try:
        for dirpath, _dirnames, filenames in os.walk(path):
            for name in filenames:
                try:
                    latest = max(latest, os.path.getmtime(os.path.join(dirpath, name)))
                except OSError:
                    continue
    except OSError:
        pass
    return latest


# -------------------------------------------------------------- 删除
def _remove_dir(path: str) -> bool:
    """rename 抢占后再删除；rename 失败说明仍被占用或权限不足。"""
    parent = os.path.dirname(path)
    tombstone = os.path.join(parent, PENDING_PREFIX + uuid.uuid4().hex)
    try:
        os.rename(path, tombstone)
    except OSError:
        return False
    try:
        shutil.rmtree(tombstone)
    except OSError:
        try:
            os.rename(tombstone, path)
        except OSError:
            # 残留的隐藏目录会在下一次 cleanup_stale 中再次尝试。
            pass
        return False
    return True


# -------------------------------------------------------------- 公共 API
def cleanup_stale(root: str, stale_hours: float = 24) -> dict:
    """删除超过阈值的账号缓存；仍在使用或删除失败的一律保留。"""
    if stale_hours < 0:
        raise ValueError("stale_hours 不能为负数")
    summary = {"deleted": 0, "skipped": 0, "failed": 0}
    root = os.path.abspath(root)
    if not os.path.isdir(root):
        return summary

    harden_dir(root)
    cutoff = time.time() - float(stale_hours) * 3600.0
    try:
        names = os.listdir(root)
    except OSError:
        return summary

    for name in names:
        path = os.path.join(root, name)
        if not os.path.isdir(path) or os.path.islink(path):
            continue
        if not _is_safe_name(name) and not name.startswith(PENDING_PREFIX):
            continue
        # 顺带修复旧版本缓存的 ACL；失败不影响后续判断。
        harden_dir(path)
        if _last_used(path) >= cutoff:
            summary["skipped"] += 1
            continue
        if not _is_idle(path):
            summary["skipped"] += 1
            continue
        if _remove_dir(path):
            summary["deleted"] += 1
        else:
            summary["failed"] += 1
    return summary


def purge_account(root: str, account: str) -> int:
    """删除指定账号缓存；不存在、被占用或失败时返回 0。"""
    if not _is_safe_name(account):
        raise ValueError("账号标识不合法")
    root = os.path.abspath(root)
    path = os.path.join(root, account)
    if not os.path.isdir(path) or os.path.islink(path):
        return 0
    if not _is_idle(path):
        return 0
    return 1 if _remove_dir(path) else 0


def purge_all(root: str) -> int:
    """删除 root 下所有账号缓存；返回实际删除的目录数量。"""
    root = os.path.abspath(root)
    if not os.path.isdir(root):
        return 0
    deleted = 0
    try:
        names = os.listdir(root)
    except OSError:
        return 0
    for name in names:
        if not _is_safe_name(name) and not name.startswith(PENDING_PREFIX):
            continue
        path = os.path.join(root, name)
        if not os.path.isdir(path) or os.path.islink(path):
            continue
        if not _is_idle(path):
            continue
        if _remove_dir(path):
            deleted += 1
    return deleted


# ------------------------------------------------------------------ CLI
def _emit(payload: dict, code: int = 0) -> int:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))
    sys.stdout.write("\n")
    sys.stdout.flush()
    return code


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="relation-wechat-cache")
    parser.add_argument("--root", help="缓存根目录（默认 %%LOCALAPPDATA%%\\Relation\\wechat-cache）")
    sub = parser.add_subparsers(dest="cmd", required=True)

    cleanup = sub.add_parser("cleanup")
    cleanup.add_argument("--stale-hours", type=float, default=24)

    purge = sub.add_parser("purge")
    purge.add_argument("--account", required=True)

    sub.add_parser("purge-all")
    return parser


def main(argv=None) -> int:
    if _IS_WINDOWS:
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass
    args = build_parser().parse_args(argv)
    root = args.root or default_root()
    try:
        if args.cmd == "cleanup":
            data = cleanup_stale(root, stale_hours=args.stale_hours)
        elif args.cmd == "purge":
            data = {"deleted": purge_account(root, args.account)}
        else:
            data = {"deleted": purge_all(root)}
    except ValueError as exc:
        return _emit({"ok": False, "error": {"code": "VALIDATION", "message": str(exc)}}, 1)
    except Exception:  # noqa: BLE001 - 不输出路径等细节
        return _emit(
            {"ok": False, "error": {"code": "CACHE_ERROR", "message": "缓存清理失败"}},
            1,
        )
    return _emit({"ok": True, "data": data})


if __name__ == "__main__":
    sys.exit(main())
