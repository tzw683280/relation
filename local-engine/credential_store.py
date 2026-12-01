# -*- coding: utf-8 -*-
"""Windows Credential Manager 读写（Relation 编写，GPL-3.0）。

API Key 只写入操作系统凭据库，不落文件、不进数据库、不写日志。
非 Windows 或调用失败时明确报错，绝不回退到明文存储。
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt

CRED_TYPE_GENERIC = 1
CRED_PERSIST_LOCAL_MACHINE = 2
ERROR_NOT_FOUND = 1168


class CredentialError(RuntimeError):
    pass


class _FILETIME(ctypes.Structure):
    _fields_ = [("dwLowDateTime", wt.DWORD), ("dwHighDateTime", wt.DWORD)]


class _CREDENTIAL(ctypes.Structure):
    _fields_ = [
        ("Flags", wt.DWORD),
        ("Type", wt.DWORD),
        ("TargetName", wt.LPWSTR),
        ("Comment", wt.LPWSTR),
        ("LastWritten", _FILETIME),
        ("CredentialBlobSize", wt.DWORD),
        ("CredentialBlob", ctypes.POINTER(ctypes.c_byte)),
        ("Persist", wt.DWORD),
        ("AttributeCount", wt.DWORD),
        ("Attributes", ctypes.c_void_p),
        ("TargetAlias", wt.LPWSTR),
        ("UserName", wt.LPWSTR),
    ]


_PCREDENTIAL = ctypes.POINTER(_CREDENTIAL)


class CredentialStore:
    """每个 Relation 密钥一条通用凭据，TargetName 形如 Relation/provider/deepseek。"""

    def __init__(self) -> None:
        try:
            self._advapi = ctypes.WinDLL("advapi32", use_last_error=True)
        except (AttributeError, OSError) as exc:  # 非 Windows 平台
            raise CredentialError("当前系统不支持 Windows Credential Manager") from exc
        self._advapi.CredWriteW.argtypes = [ctypes.POINTER(_CREDENTIAL), wt.DWORD]
        self._advapi.CredWriteW.restype = wt.BOOL
        self._advapi.CredReadW.argtypes = [wt.LPCWSTR, wt.DWORD, wt.DWORD, ctypes.POINTER(_PCREDENTIAL)]
        self._advapi.CredReadW.restype = wt.BOOL
        self._advapi.CredDeleteW.argtypes = [wt.LPCWSTR, wt.DWORD, wt.DWORD]
        self._advapi.CredDeleteW.restype = wt.BOOL
        self._advapi.CredFree.argtypes = [ctypes.c_void_p]
        self._advapi.CredFree.restype = None

    def set(self, target: str, secret: str) -> None:
        blob = secret.encode("utf-16-le")
        buffer = ctypes.create_string_buffer(blob, len(blob))
        cred = _CREDENTIAL()
        cred.Flags = 0
        cred.Type = CRED_TYPE_GENERIC
        cred.TargetName = target
        cred.Comment = "Relation 设备级 API Key"
        cred.CredentialBlobSize = len(blob)
        cred.CredentialBlob = ctypes.cast(buffer, ctypes.POINTER(ctypes.c_byte))
        cred.Persist = CRED_PERSIST_LOCAL_MACHINE
        cred.UserName = "relation"
        if not self._advapi.CredWriteW(ctypes.byref(cred), 0):
            raise CredentialError("写入 Credential Manager 失败（错误码 %d）"
                                  % ctypes.get_last_error())

    def get(self, target: str) -> str | None:
        ptr = _PCREDENTIAL()
        if not self._advapi.CredReadW(target, CRED_TYPE_GENERIC, 0, ctypes.byref(ptr)):
            err = ctypes.get_last_error()
            if err == ERROR_NOT_FOUND:
                return None
            raise CredentialError("读取 Credential Manager 失败（错误码 %d）" % err)
        try:
            cred = ptr.contents
            size = cred.CredentialBlobSize
            if not size:
                return ""
            raw = ctypes.string_at(cred.CredentialBlob, size)
            try:
                return raw.decode("utf-16-le")
            except UnicodeDecodeError:
                return raw.decode("utf-8", errors="replace")
        finally:
            self._advapi.CredFree(ptr)

    def delete(self, target: str) -> bool:
        if self._advapi.CredDeleteW(target, CRED_TYPE_GENERIC, 0):
            return True
        err = ctypes.get_last_error()
        if err == ERROR_NOT_FOUND:
            return False
        raise CredentialError("删除 Credential Manager 凭据失败（错误码 %d）" % err)
