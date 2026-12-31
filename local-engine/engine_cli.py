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
import hashlib
import heapq
import itertools
import sqlite3
import re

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
from wx4.reader import Wx4Data  # noqa: E402

from credential_store import CredentialError, CredentialStore  # noqa: E402
import wechat_cache  # noqa: E402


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


def active_accounts(accounts: list[dict], processes: list[dict]) -> list[dict]:
    """只核对当前 Windows 用户的微信正在使用的已知账号目录，不读取文件内容。"""
    import psutil

    if not accounts or not processes:
        return []
    owner = psutil.Process().username().casefold()
    roots = {os.path.normcase(os.path.normpath(a["db_storage"])): a for a in accounts}
    opened = set()
    for proc in processes:
        try:
            client = psutil.Process(proc["pid"])
            if client.name().casefold() != "weixin.exe" or client.username().casefold() != owner:
                continue
            for item in client.open_files():
                filename = os.path.normcase(os.path.normpath(item.path))
                if not re.fullmatch(r"(?:session|contact|message_\d+)\.db(?:-wal|-shm)?",
                                    os.path.basename(filename), re.I):
                    continue
                directory = os.path.dirname(filename)
                while directory and directory != os.path.dirname(directory):
                    if directory in roots:
                        opened.add(directory)
                        break
                    directory = os.path.dirname(directory)
        except (psutil.Error, OSError):
            continue
    return [roots[root] for root in sorted(opened)]


def pick_account(wxid: str | None) -> dict | None:
    # 换号后，旧目录和旧快照仍然存在。每次打开会话前重新核对来源。
    accounts = wpaths.list_account_dirs()
    active = active_accounts(accounts, wkey.find_weixin_processes())
    matches = [a for a in active if not wxid or a["wxid"] == wxid]
    return matches[0] if len(matches) == 1 else None


# ---------------------------------------------------------------- status
def cmd_status(_args) -> int:
    desc = wpaths.describe()
    import wx4
    procs = []
    try:
        procs = wkey.find_weixin_processes()
    except Exception:  # noqa: BLE001
        pass
    active = active_accounts(desc["accounts"], procs)
    return emit({"ok": True, "data": {
        "engine": "moect-wx4",
        "engineVersion": getattr(wx4, "__version__", "unknown"),
        "python": sys.version.split()[0],
        "installPath": desc["install_path"],
        "weixinExe": desc["weixin_exe"],
        "xwechatRoot": desc["xwechat_root"],
        "loggedInWxids": [a["wxid"] for a in active],
        "activeWxids": [a["wxid"] for a in active],
        "runningProcesses": [{"pid": p["pid"], "memMb": p["mem_kb"] // 1024} for p in procs],
        "currentWxid": active[0]["wxid"] if len(active) == 1 else None,
        "accounts": [{"wxid": a["wxid"], "dirName": a["dir_name"], "dbStorage": a["db_storage"],
                      "updatedAt": int(a.get("mtime") or 0)}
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
        return fail("ACCOUNT_NOT_FOUND", "无法确认当前微信账号，请登录后刷新会话或重新连接。")
    db_storage = account["db_storage"]
    cache_dir = args.cache_dir or default_cache_dir(account["wxid"])

    before = _sources(db_storage)
    if not args.force and _cache_fresh(cache_dir, db_storage, before):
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
    old = _snapshot(cache_dir)
    # Only reuse a verified, unchanged text shard from this exact source.
    reused = set()
    if not args.force and old.get("dbStorage") == db_storage and not old.get("partial", True):
        reused = {rel for rel, stamp in before.items()
                  if old.get("sources", {}).get(rel) == stamp
                  and _valid_copy(cache_dir, rel, old)}
    selected = {rel: info for rel, info in payload.items()
                if (args.all_dbs or _normal(rel) in before) and _normal(rel) not in reused}
    if not selected and not reused:
        return fail("NO_MESSAGE_DB", "没有找到可读取的非空聊天数据库")

    started = time.time()
    wechat_cache.harden_dir(cache_dir)
    _write_cache_marker(cache_dir, db_storage, before, True, {})
    result = wdec.decrypt_all(selected, db_storage, cache_dir)
    good = reused | {_normal(rel) for rel in result["ok"]}
    copies = {rel: _stamp(os.path.join(cache_dir, rel)) for rel in good}
    changed = before != _sources(db_storage)
    partial = bool(result["failed"] or result["skipped"] or set(before) - good or changed)
    _write_cache_marker(cache_dir, db_storage, before, partial, copies)
    return emit({"ok": True, "data": {
        "wxid": account["wxid"],
        "cacheDir": cache_dir,
        "cached": False, "partial": partial,
        "decrypted": len(result["ok"]),
        "failed": [{"db": rel, "reason": reason} for rel, reason in result["failed"]],
        "skipped": [{"db": rel, "reason": reason} for rel, reason in result["skipped"]],
        "elapsedMs": int((time.time() - started) * 1000),
        "messageDbs": _count_message_dbs(cache_dir),
    }})


def _normal(rel):
    return os.path.normcase(os.path.normpath(rel))


def _cache_marker(cache_dir: str) -> str:
    return os.path.join(cache_dir, ".relation-cache.json")


def _stamp(path):
    try:
        st = os.stat(path)
        return [st.st_size, st.st_mtime_ns]
    except OSError:
        return None


def _valid_copy(root, rel, snapshot):
    stamp = _stamp(os.path.join(root, rel))
    return bool(stamp and stamp[0] and snapshot.get("copies", {}).get(rel) == stamp)


def _sources(root):
    # Changes confined to the WAL also invalidate the corresponding snapshot.
    result = {}
    for folder, _, files in os.walk(root):
        for name in files:
            if not re.fullmatch(r"(?:contact|session|message_\d+)\.db", name):
                continue
            path = os.path.join(folder, name)
            main = _stamp(path)
            if main and main[0]:
                result[os.path.normcase(os.path.relpath(path, root))] = [main, _stamp(path+"-wal")]
    return result


def _write_cache_marker(cache_dir, db_storage, before, partial, copies):
    with open(_cache_marker(cache_dir), "w", encoding="utf-8") as f:
        json.dump({"dbStorage": db_storage, "at": time.time_ns() // 1_000_000_000,
                   "sources": before, "partial": partial, "copies": copies}, f)


def _snapshot(cache_dir):
    try:
        with open(_cache_marker(cache_dir), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _cache_fresh(cache_dir, db_storage, sources):
    data = _snapshot(cache_dir)
    return (bool(sources) and not data.get("partial", True)
            and os.path.normcase(data.get("dbStorage", "")) == os.path.normcase(db_storage)
            and data.get("sources") == sources
            and all(_valid_copy(cache_dir, rel, data) for rel in sources))


def _count_message_dbs(cache_dir: str) -> int:
    n = 0
    for root, _dirs, files in os.walk(cache_dir):
        n += sum(1 for f in files if f.startswith("message_") and f.endswith(".db"))
    return n


# -------------------------------------------------------------- sessions
def _open(args):
    account = pick_account(args.wxid)
    if not account:
        return None, None
    wxid = account["wxid"] if account else (args.wxid or "")
    cache_dir = args.cache_dir or default_cache_dir(wxid)
    if not os.path.isdir(cache_dir) or _count_message_dbs(cache_dir) == 0:
        return None, None
    marker = _snapshot(cache_dir)
    if "copies" not in marker or (
        account
        and os.path.normcase(os.path.normpath(str(marker.get("dbStorage", ""))))
        != os.path.normcase(os.path.normpath(account["db_storage"]))
    ):
        return None, None

    class SnapshotData(Wx4Data):
        def _iter_db_rel(self):
            # Never fall back to stale copies from removed or failed shards.
            self.available = set()
            for rel in super()._iter_db_rel():
                key = _normal(rel)
                if _valid_copy(cache_dir, key, marker):
                    self.available.add(key)
                    yield rel
            # os.walk never yields missing files. Check against the manifest
            # even when the snapshot was complete at connect time.
            if marker.get("partial", True) or not set(marker.get("sources", {})) <= self.available:
                self.partial = True

        def snapshot_changed(self):
            return (marker != _snapshot(cache_dir) or
                    any(not _valid_copy(cache_dir, key, marker) for key in self.available))

        def page_signature(self):
            # Invalidate positional offsets when a shard disappears or returns,
            # even if the original WeChat files have not changed.
            state = [marker.get("sources"), sorted(self.available), sorted(self.msg_shards)]
            return hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()

    data = SnapshotData(cache_dir, wxid or "", account_dir=account["path"] if account else None)
    if not data.msg_dbs:
        data.close()
        return None, None
    return data, cache_dir


def cmd_sessions(args) -> int:
    data, _cache = _open(args)
    if data is None:
        return fail("NOT_CONNECTED", "当前微信账号或会话快照已不可用，请确认登录账号后重新连接。")
    try:
        sessions = data.sessions()
        items = []
        for s in sessions:
            profile = data.contacts.get(s["username"]) or {}
            avatar = s.get("avatar_url") or ""
            revision = profile.get("head_img_update_time") or profile.get("update_time")
            if avatar and isinstance(revision, int) and revision > 0:
                avatar += ("&" if "?" in avatar else "?") + "relation_v=" + str(revision)
            items.append({
                "username": s["username"],
                "displayName": s["display"],
                "kind": s.get("kind") or ("group" if s["is_group"] else "friend"),
                "isGroup": bool(s["is_group"]),
                "hasMessages": data.has_messages(s["username"]),
                "summary": s["summary"],
                "lastTime": int(s["last_time"] or 0),
                "avatarUrl": avatar,
                "cleared": ["remark"] if profile.get("remark") == "" and not data.partial else [],
                "remark": (data.contacts.get(s["username"]) or {}).get("remark") or None,
            })
        items.sort(key=lambda x: x["lastTime"], reverse=True)
        return emit({"ok": True, "data": {"wxid": data.wxid, "count": len(items),
                                          "partial": data.partial or data.snapshot_changed(), "sessions": items}})
    finally:
        data.close()


def cmd_messages(args) -> int:
    data, _cache = _open(args)
    if data is None:
        return fail("NOT_CONNECTED", "当前微信账号或会话快照已不可用，请确认登录账号后重新连接。")
    try:
        if not args.session:
            return fail("VALIDATION", "缺少 session 参数")
        if data.session_kind(args.session) is None:
            return fail("SESSION_NOT_ALLOWED", "该会话不在允许导入的范围内（仅支持好友私聊与微信群聊）")
        items, total, scanned, errors = _message_page(data, args)
        if data.snapshot_changed():
            return fail("SNAPSHOT_CHANGED", "读取期间微信快照已更新，请重新导入此范围")
        return emit({"ok": True, "data": {
            "session": args.session,
            "displayName": data.session_display(args.session),
            "kind": data.session_kind(args.session),
            "isGroup": data.session_kind(args.session) == "group",
            "total": total, "wxid": data.wxid, "scanned": scanned, "errors": errors,
            "partial": bool(errors or data.partial),
            "snapshot": data.page_signature(),
            "offset": args.offset,
            "limit": args.limit,
            "items": items,
        }})
    finally:
        data.close()


def _message_page(data, args):
    """Merge only ordered row keys. Load and decode bodies for the requested page."""
    table = data.msg_table_for(args.session)
    if not re.fullmatch(r"Msg_[0-9a-f]{32}", table):
        raise ValueError("无效会话")
    streams, layouts = [], {}
    total = errors = 0
    lower = args.start if args.start is not None else 0
    upper = args.end if args.end is not None else 4_000_000_000
    def keys(con, shard):
        nonlocal errors
        try:
            for row in con.execute(f'SELECT create_time,local_id,rowid FROM "{table}" '
                                   'WHERE create_time BETWEEN ? AND ? ORDER BY create_time,local_id,rowid',
                                   (lower, upper)):
                if not isinstance(row[0], (float, int)) or not isinstance(row[1], int):
                    errors += 1
                    continue
                yield row[0], shard, row[1], row[2]
        except sqlite3.Error:
            errors += 1
    for shard, con in data.msg_shards.items():
        if table not in data.tables_of(con):
            continue
        try:
            cols = {r[1] for r in con.execute(f'PRAGMA table_info("{table}")')}
            if not {"create_time","local_id","local_type"} <= cols or not cols.intersection({"message_content","compress_content"}):
                errors += 1
                continue
            fields = ["local_id","server_id","local_type","real_sender_id","create_time","message_content","compress_content"]
            layouts[shard] = ",".join(f if f in cols else "NULL AS "+f for f in fields) + ",NULL AS packed_info_data"
            count, invalid = con.execute(f'SELECT count(*) FILTER (WHERE create_time BETWEEN ? AND ?), '
                f'count(*) FILTER (WHERE typeof(create_time) NOT IN (\'integer\',\'real\')) FROM "{table}"',
                (lower, upper)).fetchone()
            total += count
            errors += invalid
            if count:
                streams.append(keys(con, shard))
        except sqlite3.Error:
            errors += 1
    page = list(itertools.islice(heapq.merge(*streams), args.offset,
                                args.offset + args.limit if args.limit else None))
    result = {}
    for shard in {key[1] for key in page}:
        con = data.msg_shards[shard]
        ids = [key[3] for key in page if key[1] == shard]
        names = data._name2id(con)
        try:
            rows = con.execute(f'SELECT rowid AS rid,{layouts[shard]} FROM "{table}" WHERE rowid IN ('
                               + ",".join("?" for _ in ids) + ")", ids)
            for row in rows:
                try:
                    msg = data._build_msg(row, names, args.session, shard, with_media=False)
                    if not msg["content"] and (row["message_content"] or row["compress_content"]):
                        errors += 1
                        continue
                    result[shard, row["rid"]] = _normalize(msg)
                except (TypeError, ValueError, OverflowError, AttributeError, IndexError):
                    errors += 1
        except sqlite3.Error:
            errors += 1
    items = [result[s, i] for _, s, _, i in page if (s, i) in result]
    return items, total, len(page), errors


MAX_RAW = 400


def cmd_media(args) -> int:
    """提取图片与表情（只读）：解码后写入本机媒体目录，返回逐消息关联。"""
    import media_extract

    data, _cache = _open(args)
    if data is None:
        return fail("NOT_CONNECTED", "当前微信账号或会话快照已不可用，请确认登录账号后重新连接。")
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
    content = m.get("content") or ""
    kind = m.get("kind")
    text = m.get("text", content) if kind in ("text", "quote", "system") else ""
    raw = "" if text else content[:MAX_RAW]
    quote = m.get("_quote") or {}
    return {
        "localId": m.get("local_id"), "shard": m.get("shard"),
        "parsedKind": kind,
        "quote": {"senderName": quote.get("sender"), "text": quote.get("text") or ""} if quote else None,
        "replyId": quote.get("server_id"),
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
    p.add_argument("--wxid", help="指定微信账号 wxid（默认唯一活动账号）")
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
