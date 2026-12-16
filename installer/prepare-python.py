"""Prepare a fresh win-amd64 runtime. Build machine only, no pip or global installs."""
import argparse
import hashlib
import json
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZipFile

WHEELS = {
    "psutil-7.2.2-cp37-abi3-win_amd64.whl": "eb7e81434c8d223ec4a219b5fc1c47d0417b12be7ea866e24fb5ad6e84b3d988",
    "pycryptodomex-3.24.2-cp37-abi3-win_amd64.whl": "6e912e3a21061bf8f4ce89223cb46f5e98a6b32420d08d770605891a2be266c6",
    "sqlcipher3-0.6.5-cp315-cp315-win_amd64.whl": "b5009a6ee95c741b07cbc91d412599a5b776c52b3a4a0924689e1b4880504a19",
    "zstandard-0.26.0-cp315-cp315-win_amd64.whl": "db06874cd71ca851e8f5b2dea1d56ee51662b4e192ebe31f0455dee564018ef7",
}
parser = argparse.ArgumentParser()
parser.add_argument("--cache", type=Path, default=Path(".tools/python3153-cache"))
parser.add_argument("--output", type=Path, default=Path("runtime/python"))
args = parser.parse_args()
args.cache.mkdir(parents=True, exist_ok=True)


def verified(name, digest, url=None):
    path = args.cache / name
    if not path.exists():
        if not url:
            package, version = name.split("-")[:2]
            with urlopen(f"https://pypi.org/pypi/{package}/{version}/json", timeout=30) as response:
                url = next(f["url"] for f in json.load(response)["urls"] if f["filename"] == name)
        with urlopen(url, timeout=90) as response:
            data = response.read()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"Download integrity failure: {name}")
        path.write_bytes(data)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Cache integrity failure: {path}")
    return path


embed = verified("python.zip", "7a81e95e5d28752c0a22b3eb6511738ce22749c78d58785bcd41678477b1be50",
                 "https://www.python.org/ftp/python/3.15.3/python-3.15.3-embed-amd64.zip")
wheels = [verified(name, digest) for name, digest in WHEELS.items()]
args.output.mkdir(parents=True, exist_ok=False)
with ZipFile(embed) as archive:
    archive.extractall(args.output)
for wheel in wheels:
    with ZipFile(wheel) as archive:
        # Only ship the native CPython backend. The optional CFFI backend needs extra packages.
        archive.extractall(args.output / "Lib/site-packages", members=[
            item for item in archive.namelist()
            if not item.startswith(("zstandard/_cffi.", "zstandard/backend_cffi.py"))
        ])
(args.output / "python315._pth").write_text(
    "python315.zip\n.\nLib\\site-packages\n..\\..\\local-engine\nimport site\n", encoding="ascii")
