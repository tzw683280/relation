# -*- coding: utf-8 -*-
"""QQNT 本地真实读取（P0-P2）。

只读取当前 Windows 用户已登录的官方 QQNT 数据：
* 账号要求当前用户的签名 QQNT 进程唯一占用对应候选库；
* 数据库密钥只从当前 QQ.exe 进程内存提取，并缓存到 Windows Credential Manager；
* nt_msg.db 等文件是“1024 字节腾讯头 + SQLCipher”，复制时剥离头部，WAL 一起带走；
* 读取好友、群、私聊/群聊消息，解析 40800 Protobuf 消息段；
* 输出 Relation 可直接导入的 JSON。密钥、聊天正文不写日志。
"""
from __future__ import annotations

import argparse
import contextlib
import ctypes
import ctypes.wintypes as wt
import datetime
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

try:
    from sqlcipher3 import dbapi2 as sqlcipher
except ImportError:  # pragma: no cover - 安装包会带上 sqlcipher3
    sqlcipher = None

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from credential_store import CredentialError, CredentialStore  # noqa: E402
from connectors.qq_probe import probe

HEADER_SIZE = 1024
QQ_KEY_TARGET = 'Relation/qq/{uin}'
PRAGMAS = (
    'PRAGMA cipher_page_size = 4096',
    'PRAGMA kdf_iter = 4000',
    'PRAGMA cipher_hmac_algorithm = HMAC_SHA1',
    'PRAGMA cipher_kdf_algorithm = PBKDF2_HMAC_SHA512',
)
PLACEHOLDER = {
    2: '[图片]', 3: '[文件]', 4: '[语音]', 5: '[视频]', 6: '[@某人]',
    8: '[拍一拍]', 9: '[QQ红包]', 10: '[卡片消息]', 11: '[表情]',
    16: '[卡片消息]',
}

# QQ 头像缓存：只保存从本机 QQ 数据库/缓存获得的真实头像，按账号隔离。
# 目录与 API 服务端约定一致（%LOCALAPPDATA%\Relation\qq-avatars）。
AVATAR_ROOT = Path(
    os.environ.get('RELATION_QQ_AVATAR_DIR')
    or (Path(os.environ.get('LOCALAPPDATA') or tempfile.gettempdir()) / 'Relation' / 'qq-avatars')
)
AVATAR_MAX_BYTES = 2 * 1024 * 1024
AVATAR_HOSTS = ('qlogo.cn', 'qpic.cn')
_AVATAR_NETWORK_DOWN = False

# ---------------------------------------------------------------------------
# Windows 进程 / 内存
# ---------------------------------------------------------------------------
k32 = ctypes.WinDLL('kernel32', use_last_error=True)
PROCESS_QUERY_INFORMATION = 0x0400
PROCESS_VM_READ = 0x0010
MEM_COMMIT = 0x1000
PAGE_GUARD = 0x100
PAGE_NOACCESS = 0x01
READABLE = (0x02, 0x04, 0x08, 0x20, 0x40, 0x80)


class MBI64(ctypes.Structure):
    _fields_ = [
        ('BaseAddress', ctypes.c_ulonglong), ('AllocationBase', ctypes.c_ulonglong),
        ('AllocationProtect', wt.DWORD), ('__a1', wt.DWORD),
        ('RegionSize', ctypes.c_ulonglong), ('State', wt.DWORD),
        ('Protect', wt.DWORD), ('Type', wt.DWORD), ('__a2', wt.DWORD),
    ]


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ('dwSize', wt.DWORD), ('cntUsage', wt.DWORD), ('th32ProcessID', wt.DWORD),
        ('th32DefaultHeapID', ctypes.c_void_p), ('th32ModuleID', wt.DWORD),
        ('cntThreads', wt.DWORD), ('th32ParentProcessID', wt.DWORD),
        ('pcPriClassBase', ctypes.c_long), ('dwFlags', wt.DWORD),
        ('szExeFile', ctypes.c_wchar * 260),
    ]


k32.CreateToolhelp32Snapshot.restype = wt.HANDLE
k32.CreateToolhelp32Snapshot.argtypes = [wt.DWORD, wt.DWORD]
k32.Process32FirstW.argtypes = [wt.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
k32.Process32NextW.argtypes = [wt.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
k32.OpenProcess.restype = wt.HANDLE
k32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
k32.VirtualQueryEx.restype = ctypes.c_size_t
k32.VirtualQueryEx.argtypes = [wt.HANDLE, ctypes.c_ulonglong, ctypes.POINTER(MBI64), ctypes.c_size_t]
k32.ReadProcessMemory.restype = wt.BOOL
k32.ReadProcessMemory.argtypes = [wt.HANDLE, ctypes.c_ulonglong, ctypes.c_void_p,
                                  ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
k32.CloseHandle.argtypes = [wt.HANDLE]
k32.GetLastError.restype = wt.DWORD


def find_qq_pids() -> list[int]:
    snap = k32.CreateToolhelp32Snapshot(0x00000002, 0)
    if snap == ctypes.c_void_p(-1).value:
        return []
    out = []
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(entry)
        ok = k32.Process32FirstW(snap, ctypes.byref(entry))
        while ok:
            if entry.szExeFile.lower() == 'qq.exe':
                out.append(int(entry.th32ProcessID))
            ok = k32.Process32NextW(snap, ctypes.byref(entry))
    finally:
        k32.CloseHandle(snap)
    return out


def scan_pid(pid: int) -> set[bytes]:
    handle = k32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
    if not handle:
        return set()
    found = set()
    addr = 0
    mbi = MBI64()
    size = ctypes.sizeof(mbi)
    buf = ctypes.create_string_buffer(4 * 1024 * 1024)
    read = ctypes.c_size_t(0)
    pattern = re.compile(rb'[\x20-\x7e]+')
    try:
        while addr < 0x7FFFFFFF0000:
            if k32.VirtualQueryEx(handle, addr, ctypes.byref(mbi), size) != size:
                break
            base, rsize = int(mbi.BaseAddress), int(mbi.RegionSize)
            if rsize <= 0:
                break
            if (mbi.State == MEM_COMMIT and (mbi.Protect & 0xFF) in READABLE
                    and not (mbi.Protect & PAGE_GUARD) and not (mbi.Protect & PAGE_NOACCESS)):
                off = 0
                while off < rsize:
                    n = min(len(buf), rsize - off)
                    if k32.ReadProcessMemory(handle, base + off, buf, n, ctypes.byref(read)) and read.value:
                        for match in pattern.finditer(bytes(buf.raw[:read.value])):
                            value = match.group()
                            if len(value) == 16:
                                found.add(value)
                    off += n
            addr = base + rsize
    finally:
        k32.CloseHandle(handle)
    return found


# ---------------------------------------------------------------------------
# 账号发现
# ---------------------------------------------------------------------------
def _data_roots() -> list[Path]:
    roots: list[Path] = []
    home = Path(os.environ.get('USERPROFILE', ''))
    for base in (home / 'Documents', home / 'OneDrive' / 'Documents'):
        roots.append(base / 'Tencent Files')
    for letter in 'CDEFGHIJKLMNOPQRSTUVWXYZ':
        roots.append(Path(f'{letter}:\\Tencent Files'))
    seen, out = set(), []
    for root in roots:
        key = str(root).lower()
        if key not in seen and root.is_dir():
            seen.add(key)
            out.append(root)
    return out


def _skip_root(root: Path) -> bool:
    text = str(root)
    return any(word in text for word in ('迁移', '搬家', 'backup', 'Backup', 'QQ聊天记录'))


def find_accounts() -> list[dict]:
    accounts: list[dict] = []
    for root in _data_roots():
        if _skip_root(root):
            continue
        try:
            children = [p for p in root.iterdir() if p.is_dir() and re.fullmatch(r'[1-9]\d{4,19}', p.name)]
        except OSError:
            continue
        for account_dir in children:
            nt = account_dir / 'nt_qq'
            db = nt / 'nt_db' / 'nt_msg.db'
            if not db.is_file():
                continue
            uin = account_dir.name
            accounts.append({'uin': uin, 'dataDir': str(account_dir), 'dbDir': str(nt / 'nt_db')})
    return accounts


def current_account(requested: str | None):
    opened: set[Path] = set()
    client = probe(opened)['client']
    accounts = find_accounts() if client == 'verified' else []
    matches = [a for a in accounts if Path(a['dbDir']) / 'nt_msg.db' in opened]
    account = None
    if client != 'verified':
        code = 'QQ_NOT_RUNNING' if client == 'not-running' else 'QQ_CONNECTOR_NOT_READY'
    elif not accounts:
        code = 'QQ_DATA_DIRECTORY_NOT_FOUND'
    elif len(opened) != 1 or len(matches) != 1 or (requested and matches[0]['uin'] != requested):
        code = 'QQ_ACCOUNT_NOT_DETECTED'
    else:
        account = matches[0]
        code = 'QQ_ACCOUNT_DETECTED'
    # 文件占用只能证明本机活动账号，不能证明服务器在线。
    return account, {'ok': True, 'client': client, 'login': 'unknown', 'code': code,
                     'databaseCandidate': bool(accounts) if client == 'verified' else None,
                     'account': {'uin': account['uin']} if account else None}


# ---------------------------------------------------------------------------
# 数据库密钥
# ---------------------------------------------------------------------------
@contextlib.contextmanager
def _quiet_stderr():
    """SQLCipher 对每个错误候选都会往 stderr 打印；批量试错时静音。"""
    old = os.dup(2)
    devnull = os.open(os.devnull, os.O_WRONLY)
    try:
        os.dup2(devnull, 2)
        yield
    finally:
        os.dup2(old, 2)
        os.close(devnull)
        os.close(old)


def strip_db(src: Path, dst: Path) -> Path:
    with src.open('rb') as fi, dst.open('wb') as fo:
        fi.seek(HEADER_SIZE)
        shutil.copyfileobj(fi, fo)
    return dst


def open_db(path: Path, key: str):
    if sqlcipher is None:
        raise RuntimeError('缺少 sqlcipher3，无法读取 QQ 数据库')
    uri = 'file:%s?mode=ro' % urllib.parse.quote(str(path).replace('\\', '/'), safe='/:')
    con = sqlcipher.connect(uri, uri=True)
    con.execute(PRAGMAS[0])
    con.execute("PRAGMA key = '%s'" % key.replace("'", "''"))
    for pragma in PRAGMAS[1:]:
        con.execute(pragma)
    con.execute('SELECT count(*) FROM sqlite_master').fetchone()
    return con


def key_works(stripped: Path, key: str) -> bool:
    try:
        con = open_db(stripped, key)
        con.close()
        return True
    except Exception:
        return False


def _key_target(uin: str) -> str:
    return QQ_KEY_TARGET.format(uin=uin)


def cached_key(uin: str) -> str | None:
    try:
        return CredentialStore().get(_key_target(uin))
    except CredentialError:
        return None


def save_key(uin: str, key: str) -> None:
    try:
        CredentialStore().set(_key_target(uin), key)
    except CredentialError as exc:
        raise RuntimeError('无法把 QQ 数据库密钥写入 Windows Credential Manager：%s' % exc) from exc


# ---------------------------------------------------------------------------
# 头像：本机缓存优先，官方头像地址兜底，写入 Relation 数据目录
# ---------------------------------------------------------------------------
def _image_ext(data: bytes) -> str | None:
    if data.startswith(b'\xff\xd8\xff'):
        return '.jpg'
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return '.png'
    if data.startswith(b'GIF8'):
        return '.gif'
    if data[:4] == b'RIFF' and data[8:12] == b'WEBP':
        return '.webp'
    return None


def _read_limited(path: Path) -> bytes | None:
    try:
        if not path.is_file():
            return None
        with path.open('rb') as handle:
            data = handle.read(AVATAR_MAX_BYTES + 1)
        return data if len(data) <= AVATAR_MAX_BYTES else None
    except OSError:
        return None


def _avatar_source_path(account: dict, raw) -> Path | None:
    try:
        path = Path(str(raw))
    except (TypeError, ValueError):
        return None
    if not path.is_file():
        return None
    try:
        # 只接受 QQ 数据目录内的文件，避免读取数据库中被篡改的任意路径。
        root = os.path.normcase(str(Path(account['dataDir']).resolve()))
        candidate = os.path.normcase(str(path.resolve()))
        if not candidate.startswith(root + os.sep):
            return None
    except OSError:
        return None
    return path


def _fetch_avatar(url: str) -> bytes | None:
    global _AVATAR_NETWORK_DOWN
    if _AVATAR_NETWORK_DOWN:
        return None
    try:
        parsed = urllib.parse.urlparse(url)
        host = (parsed.hostname or '').lower()
        if parsed.scheme not in ('http', 'https'):
            return None
        if not any(host == item or host.endswith('.' + item) for item in AVATAR_HOSTS):
            return None
        request = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(request, timeout=6) as response:
            if response.status != 200:
                return None
            data = response.read(AVATAR_MAX_BYTES + 1)
        return data if len(data) <= AVATAR_MAX_BYTES else None
    except urllib.error.HTTPError:
        return None
    except Exception:
        # 网络不可用时本轮直接放弃后续头像请求，避免逐个超时拖慢导入。
        _AVATAR_NETWORK_DOWN = True
        return None


def _avatar_public_path(uin: str, name: str) -> str:
    return '/api/v1/qq-assets/%s/%s' % (uin, name)


def ensure_avatar(account: dict, uid: str, source_path=None, source_url=None) -> str | None:
    """把联系人真实头像写入本机缓存，返回 Relation API 可访问的相对地址。

    优先使用 QQ 自己缓存的头像文件；没有时使用 QQ 资料库中的官方头像地址。
    两者都拿不到就返回 None，由界面显示统一中性图标，绝不伪造。
    """
    if not uid:
        return None
    uin = account['uin']
    directory = AVATAR_ROOT / uin
    base = hashlib.md5(uid.encode()).hexdigest()
    try:
        existing = sorted((f for f in directory.glob(base + '-*')
                           if f.suffix in {'.jpg', '.jpeg', '.png', '.webp'} and f.is_file()),
                          key=lambda f: f.stat().st_mtime_ns, reverse=True)
    except OSError:
        existing = []
    data = None
    local = _avatar_source_path(account, source_path) if source_path else None
    if local is not None:
        data = _read_limited(local)
    if data is None and source_url:
        # QQ 资料库保存的头像地址可能不带尺寸，补齐后才能返回图片。
        if re.search(r'[?&]s=$', source_url):
            source_url = source_url + '100'
        data = _fetch_avatar(source_url)
    if data is None:
        # 拉取失败时沿用上次成功缓存，避免页面每次重新请求。
        return _avatar_public_path(uin, existing[0].name) if existing else None
    ext = _image_ext(data)
    if ext is None:
        return _avatar_public_path(uin, existing[0].name) if existing else None
    version = hashlib.sha256(data).hexdigest()[:24]
    name = '%s-%s%s' % (base, version, ext)
    target = directory / name
    try:
        directory.mkdir(parents=True, exist_ok=True)
        if not target.is_file() or target.stat().st_size != len(data):
            temp = directory / (name + '.tmp')
            temp.write_bytes(data)
            os.replace(temp, target)
        else:
            # Re-selected content (for example switching back to a previous
            # avatar) must become the newest cache version again.
            with contextlib.suppress(OSError):
                os.utime(target, None)
        # Retain one last known-good version for in-flight UI and failed imports.
        for old in [f for f in existing if f != target][1:]:
            if old.name != name:
                with contextlib.suppress(OSError):
                    old.unlink()
        return _avatar_public_path(uin, name)
    except OSError:
        return _avatar_public_path(uin, existing[0].name) if existing else None


def extract_key(uin: str, db_path: Path, key_file: str | None = None) -> str:
    if key_file and Path(key_file).is_file():
        key = Path(key_file).read_text(encoding='ascii').strip()
        if key:
            return key
    work = Path(tempfile.mkdtemp(prefix='qq-key-'))
    stripped = strip_db(db_path, work / 'nt_msg.db')
    cached = cached_key(uin)
    # 缓存密钥先验证：QQ 关闭时也能读取已授权的本地数据。
    if cached and key_works(stripped, cached):
        shutil.rmtree(work, ignore_errors=True)
        return cached
    if cached:
        try:
            CredentialStore().delete(_key_target(uin))
        except CredentialError:
            pass
    pids = find_qq_pids()
    if not pids:
        shutil.rmtree(work, ignore_errors=True)
        raise RuntimeError('QQNT 没有运行，且没有可用的数据库密钥；请先登录官方 QQ')
    candidates: set[bytes] = set()
    for pid in pids:
        candidates |= scan_pid(pid)
    ordered = sorted(c for c in candidates if c.startswith(b'#'))
    ordered += [c for c in sorted(candidates) if not c.startswith(b'#')]
    with _quiet_stderr():
        for raw in ordered:
            try:
                key = raw.decode('ascii')
            except UnicodeDecodeError:
                continue
            if key_works(stripped, key):
                save_key(uin, key)
                shutil.rmtree(work, ignore_errors=True)
                return key
    shutil.rmtree(work, ignore_errors=True)
    raise RuntimeError('未能从当前 QQ 进程提取数据库密钥；请确认 QQ 已登录且版本受支持')


# ---------------------------------------------------------------------------
# Protobuf 消息体
# ---------------------------------------------------------------------------
def _varint(b: bytes, i: int):
    value = shift = 0
    while i < len(b):
        x = b[i]
        i += 1
        value |= (x & 0x7F) << shift
        if not (x & 0x80):
            return value, i
        shift += 7
        if shift > 63:
            raise ValueError('varint too long')
    raise ValueError('truncated varint')


def walk(b: bytes) -> list[tuple[int, object]]:
    i, out = 0, []
    while i < len(b):
        tag, i = _varint(b, i)
        field, wire = tag >> 3, tag & 7
        if wire == 0:
            value, i = _varint(b, i)
            out.append((field, value))
        elif wire == 2:
            length, i = _varint(b, i)
            if i + length > len(b):
                break
            out.append((field, b[i:i + length]))
            i += length
        elif wire == 5:
            i += 4
        elif wire == 1:
            i += 8
        else:
            break
    return out


def _dget(items):
    result = {}
    for field, value in items:
        result.setdefault(field, []).append(value)
    return result


def _s2(value) -> str:
    return value.decode('utf-8', 'replace') if isinstance(value, bytes) else ''


def render(blob: bytes) -> tuple[str, str]:
    try:
        if not blob:
            return '', ''
        segments = [v for f, v in walk(blob) if f == 40800 and isinstance(v, bytes)]
        parts, reply, kinds = [], '', []
        for seg in segments:
            data = _dget(walk(seg))
            kind = data.get(45002, [None])[0]
            kinds.append(str(kind))
            if kind == 1:
                parts.append(_s2(data.get(45101, [b''])[0]))
            elif kind == 7:
                quoted = []
                for qseg in data.get(47423, []):
                    if not isinstance(qseg, bytes):
                        continue
                    qd = _dget(walk(qseg))
                    qt = qd.get(45002, [None])[0]
                    if qt == 1:
                        quoted.append(_s2(qd.get(45101, [b''])[0]))
                    elif qt in (2, 3, 4, 5, 9, 11):
                        quoted.append(PLACEHOLDER.get(qt, '[消息]'))
                quoted = [x for x in quoted if x.strip()]
                if quoted:
                    reply = '[回复: ' + ' '.join(quoted) + '] '
            elif kind == 2:
                tag = data.get(45815)
                parts.append((_s2(tag[0]).strip() if tag else '') or '[图片]')
            elif kind == 3:
                name = _s2(data.get(45402, [b''])[0])
                parts.append('[文件] ' + name if name else '[文件]')
            elif kind == 4:
                parts.append('[语音]')
            elif kind == 5:
                parts.append('[视频] ' + _s2(data.get(45402, [b''])[0]))
            elif kind == 8:
                parts.append('[拍一拍]' + (_s2(data.get(47705, [b''])[0])
                                           or _s2(data.get(47714, [b''])[0])))
            elif kind == 9:
                parts.append(_s2(data.get(48448, [b''])[0]) or '[QQ红包]')
            elif kind == 10:
                parts.append('[卡片消息]')
            elif kind == 11:
                parts.append('[表情]' + _s2(data.get(80900, [b''])[0]))
            elif kind == 16:
                parts.append('[卡片消息]')
            else:
                parts.append(PLACEHOLDER.get(kind, '[消息段%s]' % kind))
        text = reply + ''.join(parts)
        if not text.strip():
            if kinds and all(str(k) == '6' for k in kinds):
                text = '[@某人]'
            elif not kinds:
                text = '[系统消息]'
            else:
                text = '[空消息]'
        return text, ','.join(kinds)
    except Exception:
        return '[无法解析的消息]', ''


def message_kind(kinds: str, text: str) -> str:
    values = set(kinds.split(',')) if kinds else set()
    if '1' in values or (text and not text.startswith('[')):
        return 'text'
    if '2' in values:
        return 'image'
    if '3' in values:
        return 'file'
    if '4' in values:
        return 'voice'
    if '5' in values:
        return 'video'
    if '11' in values:
        return 'emoji'
    return 'other'


# ---------------------------------------------------------------------------
# 数据库读取
# ---------------------------------------------------------------------------
class QQReader:
    def __init__(self, account: dict, key: str, work: Path):
        self.account = account
        self.uin = account['uin']
        self.key = key
        self.work = work
        self.db_dir = Path(account['dbDir'])
        self.msg_db = work / 'nt_msg.db'
        self.profile_db = work / 'profile_info.db'
        self.group_db = work / 'group_info.db'
        self._snapshot(self.db_dir / 'nt_msg.db', self.msg_db)
        self._snapshot(self.db_dir / 'profile_info.db', self.profile_db)
        self._snapshot(self.db_dir / 'group_info.db', self.group_db)
        self.msg = open_db(self.msg_db, key)
        self.profile = open_db(self.profile_db, key) if self.profile_db.is_file() else None
        self.group = open_db(self.group_db, key) if self.group_db.is_file() else None
        self.profiles: dict[str, tuple[str, str, str]] = {}
        self.self_uid = ''
        self.friends = self._load_friends()
        self.members = self._load_members()
        self.groups = self._load_groups()
        self.avatar_paths: dict[str, str] = {}
        self.avatar_urls: dict[str, str] = {}
        self.avatar_name_paths: dict[str, str] = {}
        self._avatars: dict[str, str | None] = {}
        self._load_avatar_sources()

    def _load_avatar_sources(self) -> None:
        """QQ 已下载头像路径 + 资料库中的官方头像地址，均按内部 UID 索引。"""
        try:
            seen: dict[str, set[str]] = {}
            for uid, name, path in self.msg.execute(
                    "SELECT [40020],[40094],[41110] FROM recent_contact_v3_table "
                    "WHERE coalesce(cast([41110] AS TEXT), '') <> ''"):
                if not path:
                    continue
                if uid:
                    self.avatar_paths[str(uid)] = str(path)
                if name:
                    seen.setdefault(str(name), set()).add(str(path))
            # 群资料库的部分群没有稳定的内部 UID，用唯一会话名兜底。
            for name, paths in seen.items():
                if len(paths) == 1:
                    self.avatar_name_paths[name] = next(iter(paths))
        except Exception:
            pass
        if not self.profile:
            return
        try:
            for uid, url in self.profile.execute(
                    "SELECT [1000],[20004] FROM profile_info_v6 "
                    "WHERE instr(cast([20004] AS TEXT), 'qlogo') > 0"):
                if uid and url:
                    self.avatar_urls[str(uid)] = str(url)
        except Exception:
            pass

    def group_avatar(self, gid, group):
        # Never use a display name as the cache identity. Only consider a
        # legacy source path when exactly one group has that name.
        key = 'group:' + gid
        path = self.avatar_paths.get(group.get('uid')) or self.avatar_paths.get(gid)
        if not path and group.get('uniqueName'):
            path = self.avatar_name_paths.get(group['name'])
        return ensure_avatar(self.account, key, path)

    def avatar_for(self, uid: str) -> str | None:
        if not uid:
            return None
        if uid in self._avatars:
            return self._avatars[uid]
        avatar = ensure_avatar(self.account, uid, self.avatar_paths.get(uid), self.avatar_urls.get(uid))
        self._avatars[uid] = avatar
        return avatar

    def _snapshot(self, src: Path, dst: Path) -> None:
        if not src.is_file():
            return
        strip_db(src, dst)
        for suffix in ('-wal', '-shm'):
            side = Path(str(src) + suffix)
            if side.is_file():
                shutil.copy2(side, Path(str(dst) + suffix))

    def _load_friends(self) -> dict:
        self.empty_remarks = set()
        result = {}
        if not self.profile:
            return result
        try:
            for uid, uin, nick, remark in self.profile.execute(
                    'SELECT [1000],[1002],[20002],[20009] FROM profile_info_v6'):
                uid_s, uin_s = str(uid or ''), str(uin or '')
                if not uid_s:
                    continue
                if remark == '':
                    self.empty_remarks.add(uid_s)
                self.profiles[uid_s] = (uin_s, (nick or '').strip(), (remark or '').strip())
                if uin_s == self.uin:
                    self.self_uid = uid_s
        except Exception:
            return result
        try:
            buddies = list(self.profile.execute('SELECT [1000],[1002] FROM buddy_list'))
        except Exception:
            buddies = []
        for uid, uin in buddies:
            uid_s, uin_s = str(uid or ''), str(uin or '')
            if not uid_s or uin_s == self.uin:
                continue
            profile = self.profiles.get(uid_s, ('', '', ''))
            result[uid_s] = {
                'uid': uid_s, 'uin': uin_s or profile[0],
                'name': profile[2] or profile[1] or uin_s or uid_s,
                'nick': profile[1], 'remark': profile[2],
            }
        return result

    def _load_members(self) -> dict:
        result = {}
        if not self.group:
            return result
        try:
            for gid, uid, nick, alias in self.group.execute(
                    'SELECT [60001],[1000],[20002],[64029] FROM group_member3'):
                name = (alias or nick or '').strip()
                if gid and uid and name:
                    result[(str(gid), str(uid))] = name
        except Exception:
            pass
        return result

    def _load_groups(self) -> dict:
        result = {}
        if not self.group:
            return result
        group_uids = {}
        try:
            for gid, uid in self.group.execute(
                    'SELECT [60001],[60002] FROM group_detail_info_ver1'):
                if gid and uid:
                    group_uids[str(gid)] = str(uid)
        except Exception:
            pass
        try:
            for gid, name, count in self.group.execute(
                    'SELECT [60001],[60007],[60006] FROM group_list'):
                key = str(gid)
                result[key] = {
                    'groupId': key,
                    'uid': group_uids.get(key, ''),
                    'name': (name or '').strip() or key,
                    'memberCount': int(count or 0),
                }
        except Exception:
            pass
        return result

    def close(self) -> None:
        for con in (self.msg, self.profile, self.group):
            try:
                con.close()
            except Exception:
                pass


def _iso(ts) -> str:
    try:
        return datetime.datetime.fromtimestamp(int(ts), datetime.timezone.utc).isoformat().replace('+00:00', 'Z')
    except Exception:
        return datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z')


def _read_rows(reader: QQReader, kind: str, chat_id: str | None = None,
               start: str | None = None, end: str | None = None,
               after_ts: int | None = None, after_id: int | None = None,
               limit: int = 50000) -> list[dict]:
    table = 'group_msg_table' if kind == 'group' else 'c2c_msg_table'
    where, params = [], []
    if chat_id:
        where.append('[40021] = ?')
        params.append(chat_id)
    if start:
        where.append('[40050] >= ?')
        params.append(int(datetime.datetime.fromisoformat(start.replace('Z', '+00:00')).timestamp()))
    if end:
        where.append('[40050] <= ?')
        params.append(int(datetime.datetime.fromisoformat(end.replace('Z', '+00:00')).timestamp()))
    if after_ts is not None:
        where.append('([40050] > ? OR ([40050] = ? AND [40001] > ?))')
        params.extend([int(after_ts), int(after_ts), int(after_id or 0)])
    where.append('[40050] > 0')
    where.append('length([40800]) > 0')
    sql = ('SELECT [40001],[40050],[40020],[40033],[40013],[40800],[40021],[40003] FROM %s' % table)
    if where:
        sql += ' WHERE ' + ' AND '.join(where)
    sql += ' ORDER BY [40050],[40001] LIMIT ?'
    params.append(max(1, min(int(limit or 50000), 50000)))
    rows = reader.msg.execute(sql, params).fetchall()
    out = []
    for msg_id, ts, uid, uin, direction, blob, chat, seq_small in rows:
        chat_s = str(chat or '').strip()
        if not chat_s:
            continue
        text, kinds = render(blob)
        uid_s, uin_s = str(uid or ''), str(uin or '')
        is_self = (uin_s == reader.uin or uid_s == reader.self_uid
                   or (kind == 'private' and int(direction or 0) == 2))
        profile = reader.profiles.get(uid_s, ('', '', ''))
        if is_self:
            sender = '我'
        elif kind == 'group':
            sender = (reader.members.get((chat_s, uid_s)) or profile[2] or profile[1]
                      or uin_s or uid_s or '群成员')
        else:
            friend = reader.friends.get(uid_s)
            sender = ((friend['name'] if friend else '') or profile[2] or profile[1]
                      or uin_s or uid_s or '?')
        if kind == 'private':
            friend = reader.friends.get(chat_s)
            peer_uin = (friend['uin'] if friend and friend['uin']
                        else reader.profiles.get(chat_s, ('', '', ''))[0])
            chat_key = peer_uin or chat_s
        else:
            chat_key = chat_s
            peer_uin = ''
        convo = 'qq:%s:%s:%s' % (reader.uin, kind, chat_key)
        out.append({
            'externalId': 'qq:%s:%s:%s' % (reader.uin, kind, msg_id),
            'conversationExternalId': convo,
            'senderId': uin_s or uid_s,
            'senderName': sender,
            'senderIsSelf': is_self,
            'kind': message_kind(kinds, text),
            'content': text,
            'sentAt': _iso(ts),
            'seq': int(seq_small or 0),
            'metadata': {
                'source': 'qq', 'accountUin': reader.uin, 'qqMsgId': str(msg_id or ''),
                'chatId': chat_key, 'peerUid': chat_s if kind == 'private' else None,
                'peerUin': peer_uin or None, 'senderUid': uid_s, 'senderUin': uin_s,
                'direction': int(direction or 0), 'segmentTypes': kinds,
            },
        })
    return out


def _self_sent_count(reader: QQReader) -> int:
    try:
        return int(reader.msg.execute(
            "SELECT (SELECT count(*) FROM c2c_msg_table WHERE cast([40033] AS TEXT)=?)"
            " + (SELECT count(*) FROM group_msg_table WHERE cast([40033] AS TEXT)=?)",
            (reader.uin, reader.uin)).fetchone()[0] or 0)
    except Exception:
        return 0


def _message_stats(reader: QQReader, table: str) -> dict[str, tuple[int, int | None]]:
    """每个会话的消息数与最近消息时间，只统计可解析的用户消息。"""
    out: dict[str, tuple[int, int | None]] = {}
    try:
        rows = reader.msg.execute(
            "SELECT [40021], count(*), max([40050]) FROM %s "
            "WHERE coalesce(cast([40021] AS TEXT), '') <> '' "
            "AND [40050] > 0 AND length([40800]) > 0 GROUP BY [40021]" % table)
        for chat, count, last in rows:
            out[str(chat)] = (int(count or 0), int(last) if last else None)
    except Exception as exc:
        # 查询失败不能伪装成所有会话都没有历史消息。
        raise RuntimeError('QQ_MESSAGE_STATS_FAILED') from exc
    return out


def _private_chats(reader: QQReader) -> dict:
    chats = dict(reader.friends)
    try:
        chat_ids = [str(row[0]) for row in reader.msg.execute(
            "SELECT DISTINCT [40021] FROM c2c_msg_table "
            "WHERE coalesce(cast([40021] AS TEXT), '') <> '' AND [40050] > 0")]
    except Exception:
        chat_ids = []
    for uid in chat_ids:
        if uid in chats:
            continue
        profile = reader.profiles.get(uid, ('', '', ''))
        name = profile[2] or profile[1] or profile[0] or uid
        chats[uid] = {
            'uid': uid, 'uin': profile[0], 'name': name,
            'nick': profile[1], 'remark': profile[2],
        }
    return chats


def _all_groups(reader: QQReader) -> dict:
    groups = dict(reader.groups)
    try:
        group_ids = [str(row[0]) for row in reader.msg.execute(
            "SELECT DISTINCT [40021] FROM group_msg_table "
            "WHERE coalesce(cast([40021] AS TEXT), '') <> '' AND [40050] > 0")]
    except Exception:
        group_ids = []
    for gid in group_ids:
        groups.setdefault(gid, {
            'groupId': gid, 'uid': '', 'name': 'QQ群 ' + gid, 'memberCount': 0,
        })
    names = {}
    for group in groups.values():
        name = group['name']
        names[name] = names.get(name, 0) + 1
    for group in groups.values():
        group['uniqueName'] = names[group['name']] == 1
    return groups


def _verified_cursor(reader, kind, chat_id, coverage):
    """Skip only an exact prefix of the readable QQ rows, never just a matching count."""
    table = 'group_msg_table' if kind == 'group' else 'c2c_msg_table'
    rows = reader.msg.execute(
        f'SELECT [40050],[40001] FROM {table} WHERE [40021]=? '
        'AND [40050]>0 AND length([40800])>0 ORDER BY [40050],[40001] LIMIT ?',
        (chat_id, coverage['count']))
    digest = hashlib.sha256()
    count = 0
    for ts, mid in rows:
        if not isinstance(ts, int) or not isinstance(mid, int):
            return None, None
        digest.update(f'{ts}:{mid}\n'.encode('ascii'))
        count += 1
    if count and count == coverage['count'] and digest.hexdigest() == coverage['digest']:
        return ts, mid
    return None, None


def _parse_selection(reader: QQReader, raw) -> dict:
    """An explicit empty, mixed-account or invalid selection must never mean all."""
    if not isinstance(raw, list) or not 1 <= len(raw) <= 200:
        raise ValueError('QQ_INVALID_SELECTION')
    selection: dict[str, dict] = {}
    for item in raw:
        spec = item if isinstance(item, dict) else {'externalId': item}
        external = spec.get('externalId')
        if (not isinstance(external, str) or not external.startswith(f'qq:{reader.uin}:')
                or not re.fullmatch(r'qq:[1-9]\d{4,19}:(private|group):[\w-]{1,80}', external, re.ASCII)
                or external in selection):
            raise ValueError('QQ_INVALID_SELECTION')
        coverage = spec.get('coverage')
        if coverage is not None:
            if (not isinstance(coverage, dict) or type(coverage.get('count')) is not int
                    or not 0 < coverage['count'] <= 2**53 - 1
                    or not re.fullmatch('[0-9a-f]{64}', str(coverage.get('digest')))
                    or 'afterTs' in spec or 'afterId' in spec):
                raise ValueError('QQ_INVALID_SELECTION')
        elif 'afterTs' in spec or 'afterId' in spec:
            if (type(spec.get('afterTs')) is not int or spec['afterTs'] <= 0
                    or not re.fullmatch(r'-?[0-9]{1,19}', str(spec.get('afterId')))):
                raise ValueError('QQ_INVALID_SELECTION')
        selection[external] = spec
    return selection


def _selected_rows(reader, kind, chat_id, spec, start, end, limit):
    ts, mid = spec.get('afterTs'), spec.get('afterId')
    if spec.get('coverage') and not start and not end:
        ts, mid = _verified_cursor(reader, kind, chat_id, spec['coverage'])
    return _read_rows(reader, kind, chat_id, start, end, ts, mid, limit)


def build_payload(account: dict, key: str, start: str | None = None, end: str | None = None,
                  after_ts: int | None = None, after_id: int | None = None,
                  limit: int = 50000, sessions=None) -> dict:
    work = Path(tempfile.mkdtemp(prefix='qq-read-'))
    reader = QQReader(account, key, work)
    try:
        self_sent = _self_sent_count(reader)
        private_chats = _private_chats(reader)
        groups = _all_groups(reader)
        selection = _parse_selection(reader, sessions) if sessions is not None else None

        peer_to_uid: dict[str, str] = {}
        for uid, friend in sorted(private_chats.items()):
            peer = friend['uin'] or reader.profiles.get(uid, ('', '', ''))[0] or uid
            peer_to_uid.setdefault(peer, uid)

        selected_private: list[tuple[str, str]] = []
        selected_group: list[tuple[str, str]] = []
        if selection is None:
            selected_private = [
                ('qq:%s:private:%s' % (reader.uin, peer), uid)
                for peer, uid in peer_to_uid.items()
            ]
            selected_group = [('qq:%s:group:%s' % (reader.uin, gid), gid) for gid in groups]
        else:
            for external in selection:
                match = re.fullmatch(r'qq:\d+:(private|group):(.+)', external)
                if not match:
                    continue
                kind, chat_id = match.group(1), match.group(2)
                if kind == 'private' and chat_id in peer_to_uid:
                    selected_private.append((external, peer_to_uid[chat_id]))
                elif kind == 'group' and chat_id in groups:
                    selected_group.append((external, chat_id))

        contacts, conversations = [], []
        for external, uid in selected_private:
            friend = private_chats[uid]
            peer = friend['uin'] or reader.profiles.get(uid, ('', '', ''))[0] or uid
            contacts.append({
                'externalId': external, 'displayName': friend['name'], 'kind': 'private',
                'qqUin': peer, 'remark': friend['remark'] or None,
                'avatarUrl': reader.avatar_for(uid),
                'metadata': {'source': 'qq', 'accountUin': reader.uin, 'uid': uid,
                             'qqUin': peer, 'remarkCleared': uid in reader.empty_remarks},
            })
            conversations.append({
                'externalId': external, 'contactExternalId': external,
                'title': friend['name'], 'kind': 'direct',
                'metadata': {'source': 'qq', 'accountUin': reader.uin, 'uid': uid,
                             'qqUin': peer},
            })
        for external, gid in selected_group:
            group = groups[gid]
            contacts.append({
                'externalId': external, 'displayName': group['name'], 'kind': 'group',
                'groupId': gid, 'memberCount': group['memberCount'],
                'avatarUrl': reader.group_avatar(gid, group),
                'metadata': {'source': 'qq', 'accountUin': reader.uin, 'groupId': gid, 'stableGroupAvatar': True,
                             'memberCount': group['memberCount']},
            })
            conversations.append({
                'externalId': external, 'contactExternalId': external,
                'title': group['name'], 'kind': 'group',
                'metadata': {'source': 'qq', 'accountUin': reader.uin, 'groupId': gid, 'stableGroupAvatar': True,
                             'memberCount': group['memberCount']},
            })

        messages: list[dict] = []
        if selection is None:
            private = _read_rows(reader, 'private', start=start, end=end,
                                 after_ts=after_ts, after_id=after_id, limit=limit)
            group = _read_rows(reader, 'group', start=start, end=end,
                               after_ts=after_ts, after_id=after_id, limit=limit)
            messages = private + group
        else:
            for external, uid in selected_private:
                messages += _selected_rows(reader, 'private', uid, selection[external], start, end, limit)
            for external, gid in selected_group:
                messages += _selected_rows(reader, 'group', gid, selection[external], start, end, limit)
        messages.sort(key=lambda item: (item['sentAt'], int(item['seq'] or 0)))
        return {
            'ok': True, 'account': {
                'uin': reader.uin, 'dataDir': account['dataDir'],
                'confirmedBy': 'self-messages' if self_sent else 'open-database',
            },
            'contacts': contacts, 'conversations': conversations, 'messages': messages,
            'counts': {
                'friends': len(reader.friends), 'privateChats': len(private_chats),
                'groups': len(groups), 'privateMessages': sum(':private:' in m['conversationExternalId'] for m in messages),
                'groupMessages': sum(':group:' in m['conversationExternalId'] for m in messages),
                'selectedSessions': 0 if selection is None else len(selected_private) + len(selected_group),
            },
        }
    finally:
        reader.close()
        shutil.rmtree(work, ignore_errors=True)


def build_sessions(account: dict, key: str) -> dict:
    """列出真实好友/群会话，带消息数、最近消息时间和头像，用于导入页选择。"""
    work = Path(tempfile.mkdtemp(prefix='qq-sessions-'))
    reader = QQReader(account, key, work)
    try:
        self_sent = _self_sent_count(reader)
        private_stats = _message_stats(reader, 'c2c_msg_table')
        group_stats = _message_stats(reader, 'group_msg_table')
        private_chats = _private_chats(reader)
        groups = _all_groups(reader)
        sessions = []
        seen = set()
        for uid, friend in sorted(private_chats.items()):
            peer = friend['uin'] or reader.profiles.get(uid, ('', '', ''))[0] or uid
            if peer in seen:
                continue
            seen.add(peer)
            external = 'qq:%s:private:%s' % (reader.uin, peer)
            count, last = private_stats.get(uid, (0, None))
            sessions.append({
                'id': external, 'externalId': external, 'contactExternalId': external,
                'kind': 'friend', 'displayName': friend['name'],
                'cleared': ['remark'] if uid in reader.empty_remarks else [],
                'avatarUrl': reader.avatar_for(uid), 'peerUin': peer, 'remark': friend.get('remark') or None,
                'messageCount': count,
                'lastMessageAt': _iso(last) if last else None,
            })
        for gid, group in sorted(groups.items()):
            external = 'qq:%s:group:%s' % (reader.uin, gid)
            count, last = group_stats.get(gid, (0, None))
            sessions.append({
                'id': external, 'externalId': external, 'contactExternalId': external,
                'kind': 'group', 'displayName': group['name'],
                'avatarUrl': reader.group_avatar(gid, group),
                'groupId': gid, 'memberCount': group['memberCount'],
                'messageCount': count,
                'lastMessageAt': _iso(last) if last else None,
            })
        sessions.sort(key=lambda item: (item['lastMessageAt'] or '', item['displayName']),
                      reverse=True)
        ranges = []
        for table in ('c2c_msg_table', 'group_msg_table'):
            try:
                row = reader.msg.execute(
                    'SELECT min([40050]), max([40050]) FROM %s '
                    'WHERE [40050] > 0 AND length([40800]) > 0' % table).fetchone()
                if row and row[0]:
                    ranges.append((int(row[0]), int(row[1])))
            except Exception:
                pass
        return {
            'ok': True,
            'account': {
                'uin': reader.uin, 'dataDir': account['dataDir'],
                'confirmedBy': 'self-messages' if self_sent else 'open-database',
            },
            'sessions': sessions,
            'counts': {
                'friends': len(reader.friends),
                'privateChats': len(private_chats),
                'groups': len(groups),
                'sessionsWithMessages': sum(1 for item in sessions if item['messageCount'] > 0),
                'messages': sum(item['messageCount'] for item in sessions),
            },
            'range': {
                'start': _iso(min(item[0] for item in ranges)) if ranges else None,
                'end': _iso(max(item[1] for item in ranges)) if ranges else None,
            },
        }
    finally:
        reader.close()
        shutil.rmtree(work, ignore_errors=True)


# ---------------------------------------------------------------------------
# 媒体提取（图片 / 表情）
# ---------------------------------------------------------------------------
MEDIA_IMAGE_EXTS = {'.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'}
MEDIA_MAX_BYTES = 30 * 1024 * 1024
HEX32 = re.compile(rb'[0-9a-fA-F]{32}')


def _media_dir_default(override: str | None = None) -> str:
    if override:
        return override
    env = os.environ.get('RELATION_MEDIA_DIR')
    if env:
        return env
    base = os.environ.get('LOCALAPPDATA') or tempfile.gettempdir()
    return str(Path(base) / 'Relation' / 'media')


def _media_indexes(account: dict) -> tuple[dict, dict]:
    """按 MD5 / 文件名建立图片索引；缩略图单独索引，优先返回原图。"""
    base = Path(account['dataDir']) / 'nt_qq' / 'nt_data'
    roots = [base / 'Pic', base / 'Emoji', base / 'MarketFace']
    main: dict[str, str] = {}
    thumb: dict[str, str] = {}
    for root in roots:
        if not root.is_dir():
            continue
        try:
            walker = os.walk(root)
            for dirpath, _dirs, files in walker:
                is_thumb = 'thumb' in dirpath.lower()
                for name in files:
                    ext = os.path.splitext(name)[1].lower()
                    if ext not in MEDIA_IMAGE_EXTS:
                        continue
                    full = os.path.join(dirpath, name)
                    target = thumb if is_thumb else main
                    stem = os.path.splitext(name)[0].lower()
                    target.setdefault(stem, full)
                    for value in re.findall(r'[0-9a-fA-F]{32}', name):
                        target.setdefault(value.lower(), full)
        except OSError:
            continue
    return main, thumb


def _media_rows(reader: 'QQReader', kind: str, chat_id: str | None,
                start: str | None, end: str | None, limit: int) -> list[tuple]:
    table = 'group_msg_table' if kind == 'group' else 'c2c_msg_table'
    where, params = [], []
    if chat_id:
        where.append('[40021] = ?')
        params.append(chat_id)
    if start:
        where.append('[40050] >= ?')
        params.append(int(datetime.datetime.fromisoformat(start.replace('Z', '+00:00')).timestamp()))
    if end:
        where.append('[40050] <= ?')
        params.append(int(datetime.datetime.fromisoformat(end.replace('Z', '+00:00')).timestamp()))
    where.extend(['[40050] > 0', 'length([40800]) > 0'])
    sql = 'SELECT [40001],[40050],[40800],[40021] FROM %s WHERE %s ORDER BY [40050],[40001] LIMIT ?' % (
        table, ' AND '.join(where))
    params.append(max(1, min(int(limit or 20000), 50000)))
    return list(reader.msg.execute(sql, params).fetchall())


def _segment_hashes(seg: bytes) -> list[str]:
    found = [match.group(0).decode('ascii').lower() for match in HEX32.finditer(seg)]
    try:
        for _field, value in walk(seg):
            if isinstance(value, bytes):
                text = value.decode('ascii', 'ignore')
                if re.fullmatch(r'[0-9a-fA-F]{32}', text):
                    found.append(text.lower())
    except (ValueError, IndexError):
        pass
    return list(dict.fromkeys(found))


def _write_media_file(media_dir: str, data: bytes) -> dict:
    ext = _image_ext(data)
    mime = {
        '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
        '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
    }.get((ext or '').lower(), 'application/octet-stream')
    sha = hashlib.sha256(data).hexdigest()
    folder = Path(media_dir) / sha[:2]
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / (sha + (ext or '.bin'))
    if not target.exists():
        temporary = target.with_suffix(target.suffix + '.part')
        temporary.write_bytes(data)
        temporary.replace(target)
    return {'sha256': sha, 'mime': mime, 'byteSize': len(data)}


def build_media(account: dict, key: str, sessions: list[str], media_dir: str | None = None,
                start: str | None = None, end: str | None = None,
                limit: int = 20000) -> dict:
    """尽力匹配 QQNT 本地图片/表情缓存；找不到文件时明确返回 missing。"""
    work = Path(tempfile.mkdtemp(prefix='qq-media-'))
    reader = QQReader(account, key, work)
    try:
        media_dir = _media_dir_default(media_dir)
        main_index, thumb_index = _media_indexes(account)
        private_chats = _private_chats(reader)
        groups = _all_groups(reader)
        peer_to_uid: dict[str, str] = {}
        for uid, friend in sorted(private_chats.items()):
            peer = friend['uin'] or reader.profiles.get(uid, ('', '', ''))[0] or uid
            peer_to_uid.setdefault(peer, uid)

        targets: list[tuple[str, str, str]] = []
        for external in _parse_selection(reader, sessions):
            match = re.fullmatch(r'qq:\d+:(private|group):(.+)', external)
            if not match:
                continue
            kind, chat = match.group(1), match.group(2)
            if kind == 'private' and chat in peer_to_uid:
                targets.append((external, 'private', peer_to_uid[chat]))
            elif kind == 'group' and chat in groups:
                targets.append((external, 'group', chat))

        counts = {'images': 0, 'stickers': 0, 'ready': 0, 'encrypted': 0,
                  'missing': 0, 'failed': 0, 'bytes': 0}
        items: list[dict] = []
        for external, kind, chat_id in targets:
            for msg_id, _ts, blob, _chat in _media_rows(reader, kind, chat_id, start, end, limit):
                if not blob:
                    continue
                segments = [value for field, value in walk(blob)
                            if field == 40800 and isinstance(value, bytes)]
                for seg in segments:
                    try:
                        data = _dget(walk(seg))
                        seg_kind = str(data.get(45002, [None])[0])
                    except (ValueError, IndexError):
                        continue
                    if seg_kind not in ('2', '11'):
                        continue
                    media_kind = 'image' if seg_kind == '2' else 'sticker'
                    base = {
                        'externalMessageId': 'qq:%s:%s:%s' % (reader.uin, kind, msg_id),
                        'contactExternalId': external,
                        'kind': media_kind,
                        'sha256': None,
                        'thumbSha256': None,
                        'mime': 'application/octet-stream',
                        'byteSize': 0,
                        'fileName': None,
                        'width': None,
                        'height': None,
                        'status': 'missing',
                    }
                    source = None
                    for value in _segment_hashes(seg):
                        source = main_index.get(value) or thumb_index.get(value)
                        if source:
                            break
                    if not source:
                        counts['missing'] += 1
                        items.append(base)
                        continue
                    try:
                        raw = Path(source).read_bytes()
                    except OSError:
                        counts['missing'] += 1
                        items.append(base)
                        continue
                    if len(raw) > MEDIA_MAX_BYTES:
                        base['status'] = 'failed'
                        counts['failed'] += 1
                        items.append(base)
                        continue
                    if not _image_ext(raw):
                        base['status'] = 'failed'
                        counts['failed'] += 1
                        items.append(base)
                        continue
                    written = _write_media_file(media_dir, raw)
                    base.update(written)
                    base['status'] = 'ready'
                    base['fileName'] = os.path.basename(source)
                    counts['images' if media_kind == 'image' else 'stickers'] += 1
                    counts['ready'] += 1
                    counts['bytes'] += base['byteSize']
                    items.append(base)
        return {'mediaDir': media_dir, 'counts': counts, 'items': items,
                'sessions': [item[0] for item in targets]}
    finally:
        reader.close()
        shutil.rmtree(work, ignore_errors=True)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['status', 'sessions', 'read', 'payload', 'key', 'media'])
    parser.add_argument('--account')
    parser.add_argument('--key-file', default=os.environ.get('QQ_KEY_FILE'))
    parser.add_argument('--kind', choices=['private', 'group'])
    parser.add_argument('--chat')
    parser.add_argument('--start')
    parser.add_argument('--end')
    parser.add_argument('--after-ts', type=int)
    parser.add_argument('--after-id', type=int)
    parser.add_argument('--limit', type=int, default=50000)
    parser.add_argument('--sessions', help='JSON 数组：选中的会话及可选增量游标')
    parser.add_argument('--media-dir', help=r'媒体文件输出目录（默认 %%LOCALAPPDATA%%\Relation\media）')
    return parser


def main() -> int:
    args = build_parser().parse_args()
    account, status = current_account(args.account)
    if args.command == 'status':
        print(json.dumps(status, ensure_ascii=False))
        return 0
    if not account:
        print(json.dumps({'ok': False, 'error': status['code']}))
        return 1
    key = extract_key(account['uin'], Path(account['dbDir']) / 'nt_msg.db', args.key_file)
    if args.command == 'key':
        print(json.dumps({'ok': True, 'account': {'uin': account['uin']}, 'keyCached': True},
                         ensure_ascii=False))
        return 0
    if args.command == 'sessions':
        print(json.dumps(build_sessions(account, key), ensure_ascii=False))
        return 0
    if args.command == 'read':
        work = Path(tempfile.mkdtemp(prefix='qq-read-'))
        reader = QQReader(account, key, work)
        try:
            kind = args.kind or 'private'
            rows = _read_rows(reader, kind, args.chat, args.start, args.end,
                              args.after_ts, args.after_id, args.limit)
            print(json.dumps({'ok': True, 'account': {'uin': reader.uin},
                              'kind': kind, 'messages': rows,
                              'counts': {'messages': len(rows)}}, ensure_ascii=False))
            return 0
        finally:
            reader.close()
            shutil.rmtree(work, ignore_errors=True)
    if args.command == 'media':
        sessions = json.loads(args.sessions) if args.sessions else []
        if not isinstance(sessions, list) or not sessions:
            raise RuntimeError('缺少导出的会话标识')
        payload = build_media(account, key, sessions,
                              args.media_dir, args.start, args.end, args.limit)
        print(json.dumps({'ok': True, 'account': {'uin': account['uin']},
                          'media': payload}, ensure_ascii=False))
        return 0
    sessions = json.loads(args.sessions) if args.sessions is not None else None
    if args.sessions is not None and sessions is None:
        raise ValueError('QQ_INVALID_SELECTION')
    payload = build_payload(account, key, args.start, args.end, args.after_ts,
                            args.after_id, args.limit, sessions)
    print(json.dumps(payload, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:
        # 不将底层异常中的路径、账号或凭据送入 Bridge。
        code = 'QQ_CONNECTOR_NOT_READY'
        if isinstance(exc, OSError) or (sqlcipher and isinstance(exc, sqlcipher.DatabaseError)):
            code = 'QQ_DATABASE_UNAVAILABLE'
            if 'file is not a database' in str(exc).lower():
                code = 'QQ_DATABASE_DECRYPT_FAILED'
        elif str(exc) == 'QQ_MESSAGE_STATS_FAILED':
            code = 'QQ_MESSAGE_STATS_FAILED'
        elif '提取数据库密钥' in str(exc):
            code = 'QQ_DATABASE_AUTH_UNAVAILABLE'
        elif '缺少 sqlcipher3' in str(exc):
            code = 'QQ_SQLCIPHER_UNAVAILABLE'
        print(json.dumps({'ok': False, 'error': code}))
        sys.exit(1)
