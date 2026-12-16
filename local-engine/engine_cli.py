# -*- coding: utf-8 -*-
"""Relation 本地微信读取引擎（CLI，输出 JSON）。

本文件由 Relation 编写，以 GPL-3.0 发布，内部调用同目录 `moect/wx4`
（来自 Moect / WeChatMsg-4x，GPL-3.0）完成密钥提取、数据库解密与消息解析。
整个 local-engine 目录作为独立的 GPL-3.0 组件分发；Relation 主程序不链接它，
只通过受限命令行/本地接口调用。

安全约束：
  * 只读：不写微信原始目录，不改原始数据库；
  * 密钥只在内存中使用，验证后立即丢弃，不落盘、不上传；
  * 解密产物写入独立的本地缓存目录，供读取使用。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import traceback

# Windows 控制台默认 GBK，JSON 里有中文，强制 UTF-8
if sys.platform == "win32":
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE_DIR = os.path.join(HERE, "moect")
if ENGINE_DIR not in sys.path:
    sys.path.insert(0, ENGINE_DIR)

from wx4 import decrypt as wdec  # noqa: E402
from wx4 import key as wkey  # noqa: E402
from wx4 import paths as wpaths  # noqa: E402
from wx4.reader import open_data  # noqa: E402

from credential_store import CredentialError, CredentialStore  # noqa: E402
import wechat_cache  # noqa: E402

# 文本读取只需要这几类库；媒体库按需再解，避免首次解密等待过久。
TEXT_DB_PREFIXES = ("message_", "contact.db", "session.db", "biz_message_", "message_fts")


def emit(payload: dict, code: int = 0) -> int:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))
    sys.stdout.write("\n")
    sys.stdout.flush()
    return code


def fail(code: str, message: str) -> int:
    return emit({"ok": False, "error": {"code": code, "message": message}}, 1)


def default_cache_dir(wxid: str) -> str:
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "Relation", "wechat-cache", wxid or "default")


def pick_account(wxid: str | None) -> dict | None:
    return wpaths.find_account(wxid)


# ---------------------------------------------------------------- status
def cmd_status(_args) -> int:
    desc = wpaths.describe()
    import wx4
    procs = []
    try:
        procs = wkey.find_weixin_processes()
    except Exception:  # noqa: BLE001
        pass
    return emit({"ok": True, "data": {
        "engine": "moect-wx4",
        "engineVersion": getattr(wx4, "__version__", "unknown"),
        "python": sys.version.split()[0],
        "installPath": desc["install_path"],
        "weixinExe": desc["weixin_exe"],
        "xwechatRoot": desc["xwechat_root"],
        "loggedInWxids": desc["logged_in_wxids"],
        "runningProcesses": [{"pid": p["pid"], "memMb": p["mem_kb"] // 1024} for p in procs],
        "accounts": [{"wxid": a["wxid"], "dirName": a["dir_name"], "dbStorage": a["db_storage"]}
                     for a in desc["accounts"]],
    }})


def cmd_accounts(_args) -> int:
    accounts = wpaths.list_account_dirs()
    return emit({"ok": True, "data": {"accounts": [
        {"wxid": a["wxid"], "dirName": a["dir_name"], "dbStorage": a["db_storage"],
         "updatedAt": int(a["mtime"])} for a in accounts]}})


# --------------------------------------------------------------- connect
def cmd_connect(args) -> int:
    account = pick_account(args.wxid)
    if not account:
        return fail("ACCOUNT_NOT_FOUND", "未找到微信数据目录，请确认微信已登录")
    db_storage = account["db_storage"]
    cache_dir = args.cache_dir or default_cache_dir(account["wxid"])

    if not args.force and _cache_fresh(cache_dir, db_storage):
        # 旧版本创建的缓存可能没有收敛 ACL，命中缓存时补一次（失败不致命）。
        wechat_cache.harden_dir(cache_dir)
        return emit({"ok": True, "data": {
            "wxid": account["wxid"], "cacheDir": cache_dir, "cached": True,
            "messageDbs": _count_message_dbs(cache_dir)}})

    extractor = wkey.KeyExtractor(db_storage)
    try:
        keys = extractor.extract(save_to=None)   # 密钥只在内存中，不落盘
    except RuntimeError as exc:
        return fail("WECHAT_NOT_RUNNING", str(exc))
    if not keys:
        return fail("KEY_EXTRACTION_FAILED",
                    "未能从微信进程提取到密钥：请确认微信已登录，必要时以管理员身份运行")

    payload = {rel: info for rel, info in extractor.result_payload().items()
               if not rel.startswith("_")}
    selected = {rel: info for rel, info in payload.items()
                if _is_text_db(rel) or args.all_dbs}
    if not selected:
        return fail("NO_MESSAGE_DB", "没有找到可解密的聊天数据库")

    started = time.time()
    # 先收敛缓存目录 ACL，后续写出的 .db / -wal / -shm 会继承同一权限。
    wechat_cache.harden_dir(cache_dir)
    result = wdec.decrypt_all(selected, db_storage, cache_dir)
    _write_cache_marker(cache_dir, db_storage)
    return emit({"ok": True, "data": {
        "wxid": account["wxid"],
        "cacheDir": cache_dir,
        "cached": False,
        "decrypted": len(result["ok"]),
        "failed": [{"db": rel, "reason": reason} for rel, reason in result["failed"]],
        "skipped": [{"db": rel, "reason": reason} for rel, reason in result["skipped"]],
        "elapsedMs": int((time.time() - started) * 1000),
        "messageDbs": _count_message_dbs(cache_dir),
    }})


def _is_text_db(rel: str) -> bool:
    base = os.path.basename(rel).replace("\\", "/").split("/")[-1]
    return base.startswith(TEXT_DB_PREFIXES)


def _cache_marker(cache_dir: str) -> str:
    return os.path.join(cache_dir, ".relation-cache.json")


def _write_cache_marker(cache_dir: str, db_storage: str) -> None:
    os.makedirs(cache_dir, exist_ok=True)
    with open(_cache_marker(cache_dir), "w", encoding="utf-8") as f:
        json.dump({"dbStorage": db_storage, "at": int(time.time())}, f)


def _cache_fresh(cache_dir: str, db_storage: str) -> bool:
    marker = _cache_marker(cache_dir)
    if not os.path.isfile(marker):
        return False
    try:
        with open(marker, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return False
    if os.path.normcase(data.get("dbStorage", "")) != os.path.normcase(db_storage):
        return False
    src = os.path.join(db_storage, "message", "message_0.db")
    if not os.path.isfile(src):
        return False
    cache_db = os.path.join(cache_dir, "message", "message_0.db")
    if not os.path.isfile(cache_db):
        return False
    # 缓存比源库新即认为可用；微信写入新消息后需要重新解密。
    return os.path.getmtime(cache_db) >= os.path.getmtime(src)


def _count_message_dbs(cache_dir: str) -> int:
    n = 0
    for root, _dirs, files in os.walk(cache_dir):
        n += sum(1 for f in files if f.startswith("message_") and f.endswith(".db"))
    return n


# -------------------------------------------------------------- sessions
def _open(args):
    account = pick_account(args.wxid)
    wxid = account["wxid"] if account else (args.wxid or "")
    cache_dir = args.cache_dir or default_cache_dir(wxid)
    if not os.path.isdir(cache_dir) or _count_message_dbs(cache_dir) == 0:
        return None, None
    data = open_data(cache_dir, wxid or "",
                     account_dir=account["path"] if account else None)
    return data, cache_dir


def cmd_sessions(args) -> int:
    data, _cache = _open(args)
    if data is None:
        return fail("NOT_CONNECTED", "尚未解密数据库，请先执行 connect")
    try:
        sessions = data.sessions()
        items = []
        for s in sessions:
            items.append({
                "username": s["username"],
                "displayName": s["display"],
                "kind": s.get("kind") or ("group" if s["is_group"] else "friend"),
                "isGroup": bool(s["is_group"]),
                "hasMessages": data.has_messages(s["username"]),
                "summary": s["summary"],
                "lastTime": int(s["last_time"] or 0),
                "avatarUrl": s.get("avatar_url") or "",
            })
        items.sort(key=lambda x: x["lastTime"], reverse=True)
        return emit({"ok": True, "data": {"wxid": data.wxid, "count": len(items),
                                          "sessions": items}})
    finally:
        data.close()


def cmd_messages(args) -> int:
    data, _cache = _open(args)
    if data is None:
        return fail("NOT_CONNECTED", "尚未解密数据库，请先执行 connect")
    try:
        if not args.session:
            return fail("VALIDATION", "缺少 session 参数")
        if data.session_kind(args.session) is None:
            return fail("SESSION_NOT_ALLOWED", "该会话不在允许导入的范围内（仅支持好友私聊与微信群聊）")
        if not data.has_messages(args.session):
            return fail("SESSION_EMPTY", "该会话没有可读取的消息")
        msgs = data.messages(args.session, start=args.start, end=args.end,
                             ascending=True, limit=None)
        total = len(msgs)
        page = msgs[args.offset:args.offset + args.limit] if args.limit else msgs[args.offset:]
        items = [_normalize(m) for m in page]
        return emit({"ok": True, "data": {
            "session": args.session,
            "displayName": data.session_display(args.session),
            "kind": data.session_kind(args.session),
            "isGroup": data.session_kind(args.session) == "group",
            "total": total,
            "offset": args.offset,
            "limit": args.limit,
            "items": items,
        }})
    finally:
        data.close()


MAX_TEXT = 4000
MAX_RAW = 400


def cmd_media(args) -> int:
    """提取图片与表情（只读）：解码后写入本机媒体目录，返回逐消息关联。"""
    import media_extract

    data, _cache = _open(args)
    if data is None:
        return fail("NOT_CONNECTED", "尚未解密数据库，请先执行 connect")
    try:
        if not args.session:
            return fail("VALIDATION", "缺少 session 参数")
        if data.session_kind(args.session) is None:
            return fail("SESSION_NOT_ALLOWED", "该会话不在允许导入的范围内（仅支持好友私聊与微信群聊）")
        if not data.has_messages(args.session):
            return fail("SESSION_EMPTY", "该会话没有可读取的消息")
        payload = media_extract.extract_session_media(
            data,
            args.session,
            start=args.start,
            end=args.end,
            media_dir=args.media_dir,
            max_items=max(1, min(int(args.max_items or 3000), 20000)),
            allow_key_scan=not args.no_key_scan,
        )
        return emit({"ok": True, "data": payload})
    finally:
        data.close()


def _normalize(m: dict) -> dict:
    """统一消息结构。

    只有文本消息（type=1）才会进入 text；图片/语音/表情/应用消息等只在
    rawContent 里保留原始载荷片段，绝不把 XML 或占位符当成聊天正文。
    """
    content = m.get("content") or ""
    is_text = m.get("type") == 1
    text = content[:MAX_TEXT] if is_text else ""
    raw = "" if is_text else content[:MAX_RAW]
    return {
        "localId": m.get("local_id"),
        "serverId": m.get("server_id") or None,
        "type": m.get("type"),
        "typeName": m.get("type_name"),
        "time": m.get("time_str"),
        "timestamp": int(m.get("create_time") or 0),
        "senderIsSelf": bool(m.get("is_sender")),
        "senderWxid": m.get("sender_wxid") or None,
        "senderName": m.get("sender") or None,
        "text": text,
        "rawContent": raw,
    }


# ------------------------------------------------------------------ secrets
TARGET_RE = __import__("re").compile(r"^Relation/[A-Za-z0-9/_.-]{1,80}$")


def _cred_name(raw: str) -> str:
    name = raw if raw.startswith("Relation/") else "Relation/" + raw.lstrip("/")
    if not TARGET_RE.fullmatch(name):
        raise ValueError("凭据名称不合法")
    return name


def _store():
    try:
        return CredentialStore()
    except CredentialError as exc:
        raise CredentialError(str(exc)) from exc


def cmd_secret_get(args) -> int:
    try:
        store = _store()
        value = store.get(_cred_name(args.name))
        return emit({"ok": True, "data": {"name": _cred_name(args.name), "value": value}})
    except (CredentialError, ValueError) as exc:
        return fail("SECRET_STORE_UNAVAILABLE", str(exc))


def cmd_secret_set(args) -> int:
    # 密钥通过 stdin 传入，避免出现在进程命令行里。
    secret = sys.stdin.readline().rstrip("\r\n")
    if not secret:
        return fail("VALIDATION", "密钥内容为空")
    try:
        store = _store()
        store.set(_cred_name(args.name), secret)
        return emit({"ok": True, "data": {"name": _cred_name(args.name), "saved": True}})
    except (CredentialError, ValueError) as exc:
        return fail("SECRET_STORE_UNAVAILABLE", str(exc))


def cmd_secret_delete(args) -> int:
    try:
        store = _store()
        deleted = store.delete(_cred_name(args.name))
        return emit({"ok": True, "data": {"name": _cred_name(args.name), "deleted": deleted}})
    except (CredentialError, ValueError) as exc:
        return fail("SECRET_STORE_UNAVAILABLE", str(exc))


# ------------------------------------------------------------------ main
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="relation-wechat-engine")
    p.add_argument("--wxid", help="指定微信账号 wxid（默认最近使用）")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("status").set_defaults(func=cmd_status)
    sub.add_parser("accounts").set_defaults(func=cmd_accounts)

    c = sub.add_parser("connect")
    c.add_argument("--cache-dir")
    c.add_argument("--force", action="store_true")
    c.add_argument("--all-dbs", action="store_true", help="同时解密媒体等全部数据库")
    c.set_defaults(func=cmd_connect)

    s = sub.add_parser("sessions")
    s.add_argument("--cache-dir")
    s.set_defaults(func=cmd_sessions)

    m = sub.add_parser("messages")
    m.add_argument("--cache-dir")
    m.add_argument("--session", required=True)
    m.add_argument("--start", type=int)
    m.add_argument("--end", type=int)
    m.add_argument("--limit", type=int, default=100)
    m.add_argument("--offset", type=int, default=0)
    m.set_defaults(func=cmd_messages)

    md = sub.add_parser("media")
    md.add_argument("--cache-dir")
    md.add_argument("--session", required=True)
    md.add_argument("--start", type=int)
    md.add_argument("--end", type=int)
    md.add_argument("--max-items", type=int, default=3000)
    md.add_argument("--media-dir")
    md.add_argument("--no-key-scan", action="store_true",
                    help="不扫描微信进程获取图片 AES 密钥（更快，加密图片标记为 encrypted）")
    md.set_defaults(func=cmd_media)

    for name, func in (("secret-get", cmd_secret_get),
                       ("secret-set", cmd_secret_set),
                       ("secret-delete", cmd_secret_delete)):
        sp = sub.add_parser(name)
        sp.add_argument("--name", required=True)
        sp.set_defaults(func=func)
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(traceback.format_exc())
        return fail("ENGINE_ERROR", "%s: %s" % (type(exc).__name__, exc))


if __name__ == "__main__":
    sys.exit(main())
