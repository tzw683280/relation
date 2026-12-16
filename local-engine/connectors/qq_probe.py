"""Identify a signed QQNT client using Windows process metadata only."""

import base64
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

import psutil


def process_session(pid):
    session = wintypes.DWORD()
    if not ctypes.windll.kernel32.ProcessIdToSessionId(pid, ctypes.byref(session)):
        return None
    return session.value


def signed_qqnt(executable):
    system_root = os.environ.get('SystemRoot')
    if not system_root:
        return False
    powershell = Path(system_root) / 'System32' / 'WindowsPowerShell' / 'v1.0' / 'powershell.exe'
    script = r'''
      $ErrorActionPreference = 'Stop'
      Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"
      $file = $env:RELATION_QQ_VERIFY_EXE
      $signature = Get-AuthenticodeSignature -LiteralPath $file
      if ($signature.Status -ne 'Valid' -or !$signature.SignerCertificate) { exit 1 }
      $publisher = $signature.SignerCertificate.GetNameInfo('SimpleName', $false)
      if ($publisher -notmatch '^(Tencent (Technology|Computer Systems)( \(Shenzhen\))?( Company)?([,. ]+Ltd\.?| Limited)|深圳市腾讯(计算机系统|科技)有限公司)$') { exit 1 }
      $version = (Get-Item -LiteralPath $file).VersionInfo
      if ($version.ProductName -ne 'QQ') { exit 1 }
      if ($version.FileMajorPart -lt 10 -and ($version.FileMajorPart -ne 9 -or $version.FileMinorPart -lt 9)) { exit 1 }
      exit 0
    '''
    encoded_script = base64.b64encode(script.encode('utf-16-le')).decode('ascii')
    try:
        completed = subprocess.run(
            [str(powershell), '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded_script],
            env={**os.environ, 'RELATION_QQ_VERIFY_EXE': str(executable)},
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW, timeout=6, check=False,
        )
        return completed.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def ordinary_path(path, predicate):
    try:
        info = path.lstat()
        attributes = getattr(info, 'st_file_attributes', 0)
        return not attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT and predicate(info.st_mode)
    except OSError:
        return False


def has_database_candidate(profile):
    # Only check metadata under the current profile. A historical folder is not a login signal.
    if not ordinary_path(profile, stat.S_ISDIR):
        return False
    for documents in ('Documents', '文档'):
        folders = [profile / documents, profile / documents / 'Tencent Files']
        if not all(ordinary_path(folder, stat.S_ISDIR) for folder in folders):
            continue
        try:
            for account in folders[-1].iterdir():
                if not re.fullmatch(r'[1-9][0-9]{4,19}', account.name):
                    continue
                nt = account / 'nt_qq'
                database = nt / 'nt_db'
                if (all(ordinary_path(item, stat.S_ISDIR) for item in (account, nt, database))
                        and ordinary_path(database / 'nt_msg.db', stat.S_ISREG)):
                    return True
        except OSError:
            continue
    return False


def probe(open_databases: set[Path] | None = None):
    if sys.platform != 'win32':
        return {'client': 'unsupported', 'databaseCandidate': None}
    session = process_session(os.getpid())
    if session is None:
        return {'client': 'unavailable', 'databaseCandidate': None}
    username = psutil.Process().username().casefold()
    signatures = {}
    candidate = verified = False
    for process in psutil.process_iter(['name']):
        if (process.info.get('name') or '').casefold() != 'qq.exe':
            continue
        if process_session(process.pid) != session:
            continue
        try:
            if process.username().casefold() != username:
                continue
            candidate = True
            executable = Path(process.exe())
            if not executable.is_absolute() or executable.name.casefold() != 'qq.exe':
                continue
            if executable not in signatures:
                if len(signatures) >= 2:
                    continue
                signatures[executable] = signed_qqnt(executable)
            if signatures[executable] and process.is_running() and Path(process.exe()) == executable:
                verified = True
                if open_databases is None:
                    break
                # 仅在读取器进程中比对文件占用，路径不进入探针输出。
                for item in process.open_files():
                    path = Path(item.path)
                    if path.name.casefold() == 'nt_msg.db':
                        open_databases.add(path)
        except (psutil.Error, OSError):
            continue
    if verified:
        return {'client': 'verified', 'databaseCandidate': has_database_candidate(Path.home())}
    return {'client': 'unverified' if candidate else 'not-running', 'databaseCandidate': None}


if __name__ == '__main__':
    try:
        data = probe()
    except (OSError, psutil.Error):
        data = {'client': 'unavailable', 'databaseCandidate': None}
    print(json.dumps({'ok': True, 'data': {**data, 'login': 'unknown', 'account': None}}))
