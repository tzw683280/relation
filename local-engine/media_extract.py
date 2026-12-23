# -*- coding: utf-8 -*-
"""微信聊天媒体提取（只读）。

从已解密的缓存库读取图片与表情消息，按消息中的 MD5 在会话附件目录里定位
`.dat` 文件，解码后按内容 SHA-256 写入本机媒体目录（天然去重）。

安全约束：
  * 只读微信缓存与附件目录，不修改原始文件；
  * 不联网、不上传；
  * 图片 AES 密钥只在内存中使用，扫描有超时上限，取不到就把状态标为 encrypted。
"""
from __future__ import annotations

import hashlib
import os
import re
import struct

MD5_RE = re.compile(r"\b[0-9a-f]{32}\b")
MAX_FILE_BYTES = 30 * 1024 * 1024

MIME_BY_EXT = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
}


def default_media_dir() -> str:
    override = os.environ.get("RELATION_MEDIA_DIR")
    if override:
        return override
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "Relation", "media")


def _sniff_mime(data: bytes) -> tuple[str, str]:
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", ".jpg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png", ".png"
    if data.startswith(b"GIF8"):
        return "image/gif", ".gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp", ".webp"
    if data.startswith(b"BM"):
        return "image/bmp", ".bmp"
    return "application/octet-stream", ".bin"


def _dimensions(data: bytes) -> tuple[int | None, int | None]:
    """解析常见图片尺寸；无法识别时返回空值，不做猜测。"""
    try:
        if data.startswith(b"\x89PNG\r\n\x1a\n") and len(data) >= 24:
            width, height = struct.unpack(">II", data[16:24])
            return int(width), int(height)
        if data.startswith(b"GIF8") and len(data) >= 10:
            width, height = struct.unpack("<HH", data[6:10])
            return int(width), int(height)
        if data.startswith(b"BM") and len(data) >= 26:
            width, height = struct.unpack("<ii", data[18:26])
            return abs(int(width)), abs(int(height))
        if data.startswith(b"\xff\xd8"):
            index = 2
            while index + 9 < len(data):
                if data[index] != 0xFF:
                    index += 1
                    continue
                marker = data[index + 1]
                if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB):
                    height, width = struct.unpack(">HH", data[index + 5:index + 9])
                    return int(width), int(height)
                if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
                    index += 2
                    continue
                length = struct.unpack(">H", data[index + 2:index + 4])[0]
                index += 2 + max(length, 2)
    except (struct.error, IndexError):
        pass
    return None, None


def _attach_index(attach_dir: str) -> dict[str, str]:
    index: dict[str, str] = {}
    if not attach_dir or not os.path.isdir(attach_dir):
        return index
    for root, _dirs, files in os.walk(attach_dir):
        for name in files:
            if not name.lower().endswith(".dat"):
                continue
            index.setdefault(os.path.splitext(name)[0].lower(), os.path.join(root, name))
    return index


def _write_media(media_dir: str, data: bytes) -> dict:
    sha = hashlib.sha256(data).hexdigest()
    mime, ext = _sniff_mime(data)
    folder = os.path.join(media_dir, sha[:2])
    os.makedirs(folder, exist_ok=True)
    target = os.path.join(folder, sha + ext)
    if not os.path.exists(target):
        temporary = target + ".part"
        with open(temporary, "wb") as handle:
            handle.write(data)
        os.replace(temporary, target)
    width, height = _dimensions(data)
    return {
        "sha256": sha,
        "mime": mime,
        "byteSize": len(data),
        "width": width,
        "height": height,
    }


def _decode(raw: bytes, aes_key: bytes | None):
    from wx4 import media as wmedia
    return wmedia.decode_dat(raw, aes_key, None)


def _candidate_md5s(message: dict) -> list[str]:
    hints = message.get("_media") or {}
    values: list[str] = []
    values.extend(hints.get("main_hashes") or [])
    values.extend(hints.get("hashes") or [])
    for text in (message.get("content") or "", message.get("packed_hex") or ""):
        values.extend(MD5_RE.findall(text.lower()))
    # 去重但保持优先顺序：主图 hash 在前。
    return list(dict.fromkeys(values))


def _thumb_md5s(message: dict) -> list[str]:
    hints = message.get("_media") or {}
    values: list[str] = []
    values.extend(hints.get("thumbnail_hashes") or [])
    for text in (message.get("content") or "", message.get("packed_hex") or ""):
        values.extend(MD5_RE.findall(text.lower()))
    return list(dict.fromkeys(values))


def extract_session_media(data, session: str, start=None, end=None,
                          media_dir: str | None = None, max_items: int = 3000,
                          allow_key_scan: bool = True) -> dict:
    """提取一个会话的图片与表情，返回逐消息的媒体描述。"""
    from wx4 import media as wmedia

    media_dir = media_dir or default_media_dir()
    messages = data.messages(session, start=start, end=end, ascending=True, limit=None)
    try:
        attach_dir = data.attach_dir(session) if hasattr(data, "attach_dir") else None
    except Exception:  # noqa: BLE001 - 附件目录不可用只影响媒体定位
        attach_dir = None
    index = _attach_index(attach_dir or "")
    aes_key: bytes | None = None
    key_scanned = False
    counts = {"images": 0, "stickers": 0, "ready": 0, "encrypted": 0,
              "missing": 0, "failed": 0, "bytes": 0}
    items: list[dict] = []

    def find_key(sample: str) -> bytes | None:
        nonlocal aes_key, key_scanned
        if aes_key is not None or key_scanned or not allow_key_scan:
            return aes_key
        key_scanned = True
        try:
            aes_key = wmedia.find_dat_aes_key(sample, timeout=12, wxid=data.wxid)
        except Exception:  # noqa: BLE001 - 密钥扫描失败只影响解密，不影响提取流程
            aes_key = None
        return aes_key

    def resolve(candidates: list[str]) -> str | None:
        for md5 in candidates:
            for key in (md5, md5 + "_h", md5 + "_t"):
                found = index.get(key)
                if found:
                    return found
        return None

    for message in messages:
        if len(items) >= max_items:
            break
        mtype = message.get("type")
        if mtype == 3:
            kind = "image"
        elif mtype in (47, 11000):
            kind = "sticker"
        else:
            continue
        base = {
            "localId": message.get("local_id"),
            "shard": message.get("shard"),
            "serverId": message.get("server_id") or None,
            "type": mtype,
            "kind": kind,
            "status": "missing",
            "sha256": None,
            "thumbSha256": None,
            "mime": "application/octet-stream",
            "byteSize": 0,
            "width": None,
            "height": None,
            "fileName": None,
        }
        source = resolve(_candidate_md5s(message))
        if not source:
            counts["missing"] += 1
            items.append(base)
            continue
        try:
            with open(source, "rb") as handle:
                raw = handle.read(MAX_FILE_BYTES + 1)
        except OSError:
            counts["missing"] += 1
            items.append(base)
            continue
        if len(raw) > MAX_FILE_BYTES:
            base["status"] = "failed"
            counts["failed"] += 1
            items.append(base)
            continue
        decoded = _decode(raw, aes_key)
        if decoded is None:
            decoded = _decode(raw, find_key(source))
        if decoded is None:
            base["status"] = "encrypted"
            counts["encrypted"] += 1
            items.append(base)
            continue
        written = _write_media(media_dir, decoded)
        base.update(written)
        base["status"] = "ready"
        base["fileName"] = os.path.basename(source)

        # 缩略图：单独保存为一个小文件，便于列表快速加载，不影响原图。
        if kind == "image":
            thumb_source = resolve(_thumb_md5s(message))
            if thumb_source and thumb_source != source:
                try:
                    with open(thumb_source, "rb") as handle:
                        thumb_raw = handle.read(MAX_FILE_BYTES + 1)
                    thumb = _decode(thumb_raw, aes_key)
                    if thumb is None:
                        thumb = _decode(thumb_raw, find_key(thumb_source))
                    if thumb is not None:
                        base["thumbSha256"] = _write_media(media_dir, thumb)["sha256"]
                except OSError:
                    pass

        counts["images" if kind == "image" else "stickers"] += 1
        counts["ready"] += 1
        counts["bytes"] += base["byteSize"]
        items.append(base)

    return {
        "session": session,
        "displayName": data.session_display(session),
        "mediaDir": media_dir,
        "attachFound": bool(index),
        "counts": counts,
        "items": items,
    }
