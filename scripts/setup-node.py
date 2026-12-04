"""安装工作区私有 Node/npm，不修改系统 PATH 或 Git 配置。"""
import hashlib
import io
import platform
import subprocess
import tarfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VERSION = "v22.23.5"


def setup():
    system = {"Linux": "linux", "Darwin": "darwin"}.get(platform.system())
    arch = {"x86_64": "x64", "AMD64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine())
    if not system or not arch:
        raise RuntimeError("此辅助脚本仅支持 Linux/macOS x64/arm64；Windows 请安装官方 Node.js 22+。")
    name = f"node-{VERSION}-{system}-{arch}"
    tools = ROOT / ".tools"
    destination = tools / name
    tools.mkdir(exist_ok=True)
    tools.resolve().relative_to(ROOT)
    if destination.exists():
        subprocess.run([str(destination / "bin/node"), "--version"], check=True)
        print(f"已有 Node/npm：{destination}")
        return
    filename = name + ".tar.gz"
    base = f"https://nodejs.org/dist/{VERSION}/"
    with urllib.request.urlopen(base + "SHASUMS256.txt", timeout=60) as response:
        checksums = dict(line.split()[::-1] for line in response.read().decode().splitlines())
    with urllib.request.urlopen(base + filename, timeout=120) as response:
        data = response.read(128 * 1024 * 1024 + 1)
    if len(data) > 128 * 1024 * 1024 or hashlib.sha256(data).hexdigest() != checksums.get(filename):
        raise RuntimeError("Node 官方归档 SHA256 校验失败")
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for member in archive.getmembers():
            parts = Path(member.name).parts
            if not parts or parts[0] != name or ".." in parts or Path(member.name).is_absolute():
                raise RuntimeError("Node 归档路径异常")
        archive.extractall(tools, filter="data")
    subprocess.run([str(destination / "bin/node"), "--version"], check=True)
    print(f"Node/npm 已安装并校验：{destination}")
    print("后续使用：bash scripts/dev.sh ci；bash scripts/dev.sh run package")


if __name__ == "__main__":
    setup()
