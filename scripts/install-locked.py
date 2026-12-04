"""无 npm 环境的验证辅助工具：校验 lockfile 完整性并安装当前平台依赖。

正常开发优先使用 npm ci。本工具不运行包安装钩子，不修改锁文件；
仅适用于当前工程的无钩子依赖（esbuild 使用锁定的平台二进制包）。
"""
import base64
import hashlib
import io
import json
import platform
import tarfile
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOCK = json.loads((ROOT / "package-lock.json").read_text())
OS = {"Linux": "linux", "Darwin": "darwin", "Windows": "win32"}[platform.system()]
CPU = {"x86_64": "x64", "AMD64": "x64", "aarch64": "arm64", "arm64": "arm64"}[platform.machine()]


def compatible(values, actual):
    return not values or actual in values or "any" in values


def install(item):
    name, meta = item
    if not compatible(meta.get("os"), OS) or not compatible(meta.get("cpu"), CPU):
        return
    target = ROOT / name
    if not name.startswith("node_modules/") or ".." in Path(name).parts:
        raise ValueError("锁文件包含非法安装路径")
    target.resolve().relative_to(ROOT)
    url = meta["resolved"]
    if not url.startswith("https://registry.npmjs.org/"):
        raise ValueError("仅接受 npm 官方注册表中的锁定归档")
    algorithm, expected = meta["integrity"].split("-", 1)
    if algorithm not in ("sha512", "sha256"):
        raise ValueError("不支持的完整性算法")
    with urllib.request.urlopen(url, timeout=60) as response:
        data = response.read(128 * 1024 * 1024 + 1)
    if len(data) > 128 * 1024 * 1024 or base64.b64encode(hashlib.new(algorithm, data).digest()).decode() != expected:
        raise ValueError(f"依赖完整性校验失败：{name}")
    target.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for member in archive.getmembers():
            parts = Path(member.name).parts[1:]
            if not parts:
                continue
            if ".." in parts or Path(*parts).is_absolute() or member.issym() or member.islnk():
                raise ValueError("归档包含不安全的条目")
            member.name = str(Path(*parts))
            archive.extract(member, target, filter="data")
    print(f"已校验并安装 {name} {meta['version']}")


if __name__ == "__main__":
    packages = [(name, meta) for name, meta in LOCK["packages"].items() if name]
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(install, packages))
