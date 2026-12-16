"""Release gate. Run with the staged Windows interpreter, never via system Python."""
import ctypes
import importlib
from importlib.metadata import version
from pathlib import Path
import sys
import sysconfig

root = Path(sys.executable).resolve().parent
if (sys.version_info[:3] != (3, 15, 3) or sys.version_info.releaselevel != 'final'
        or sysconfig.get_platform() != 'win-amd64' or sysconfig.get_config_var('Py_GIL_DISABLED')
        or not sys.flags.isolated or not sys.flags.utf8_mode):
    raise RuntimeError("Expected isolated x64 Python 3.15.3 with UTF-8")
if any(not Path(entry).resolve().is_relative_to(root.parents[1]) for entry in sys.path):
    raise RuntimeError("Unexpected external Python path")

import engine_cli
import wx4
import wx4.cli
import wx4.export
import wx4.forward
import wx4.game_emojis
import wx4.media
import psutil
import zstandard
import media_extract
import connectors.qq_probe
import connectors.qq_reader
if '%LOCALAPPDATA%' not in connectors.qq_reader.build_parser().format_help():
    raise RuntimeError("QQ CLI help formatting failed")
import wechat_cache
from Cryptodome.Cipher import AES
from sqlcipher3 import dbapi2 as sql
from credential_store import CredentialStore

for package, expected in {'psutil':'7.2.2', 'pycryptodomex':'3.24.2',
                          'zstandard':'0.26.0', 'sqlcipher3':'0.6.5'}.items():
    if version(package) != expected:
        raise RuntimeError(f"{package} version mismatch")
if wx4.__version__ != '4.0.0' or not psutil.Process().is_running():
    raise RuntimeError("wx4 or psutil failed")
data = '本地兼容性 & #'.encode()
if zstandard.ZstdDecompressor().decompress(zstandard.ZstdCompressor().compress(data)) != data:
    raise RuntimeError("Zstandard failed")
cipher = AES.new(bytes(16), AES.MODE_ECB)
if cipher.decrypt(cipher.encrypt(bytes(16))) != bytes(16):
    raise RuntimeError("AES failed")
db = sql.connect(':memory:')
try:
    if not db.execute('pragma cipher_version').fetchone():
        raise RuntimeError("Missing SQLCipher")
finally:
    db.close()
CredentialStore().get("Relation/RuntimeCheck/Nonexistent")
site = root / 'Lib' / 'site-packages'
counts = {'dll':0, 'extension':0, 'ffi':0}
for file in root.rglob('*'):
    if file.suffix not in ('.pyd', '.dll'):
        continue
    binary = ctypes.WinDLL(str(file))
    if file.suffix == '.dll':
        counts['dll'] += 1
        continue
    rel = file.relative_to(site if file.is_relative_to(site) else root)
    module = (*rel.parts[:-1], file.name.split('.')[0])
    if module[0] == 'Cryptodome':
        # ctypes libraries can have a dummy PyInit_* symbol on Windows.
        counts['ffi'] += 1
    elif hasattr(binary, 'PyInit_' + module[-1]):
        importlib.import_module('.'.join(module))
        counts['extension'] += 1
    else:
        raise RuntimeError(f"No Python entry point: {rel}")
print(sys.version, wx4.__version__, counts)
