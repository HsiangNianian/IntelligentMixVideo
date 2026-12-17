"""验证清华镜像覆盖用户索引且锁定包的下载地址使用镜像；在 server/ 执行 uv run --locked pytest -v。

空缓存下检查锁文件，不下载依赖，也不验证镜像服务的实时可用性。
"""

import os
from pathlib import Path
import shutil
import subprocess
import sys
import tomllib
from urllib.parse import urlsplit


def test_locked_dependencies_use_mirror_despite_user_default_index(tmp_path: Path) -> None:
    """镜像包来源和实际下载地址保持一致，用户默认索引不破坏空缓存的离线锁检查。"""
    project = tmp_path / "project"
    project.mkdir()
    server = Path(__file__).resolve().parents[1]
    for name in ("pyproject.toml", "uv.lock"):
        shutil.copyfile(server / name, project / name)
    lock_before = (project / "uv.lock").read_bytes()
    locked = tomllib.loads(lock_before.decode("utf-8"))
    registry_packages = [package for package in locked["package"] if "registry" in package["source"]]
    # 同时检查普通依赖与 CT-Punc 可选依赖，避免只改索引却仍从官方文件域名下载。
    assert {"funasr", "torch", "modelscope"} <= {package["name"] for package in registry_packages}
    for package in registry_packages:
        assert package["source"]["registry"] == "https://pypi.tuna.tsinghua.edu.cn/simple"
        artifacts = [*package.get("wheels", [])]
        if "sdist" in package:
            artifacts.append(package["sdist"])
        assert artifacts, package["name"]
        for artifact in artifacts:
            url = urlsplit(artifact["url"])
            assert (url.scheme, url.hostname) == ("https", "pypi.tuna.tsinghua.edu.cn"), artifact["url"]

    config = tmp_path / "config"
    (config / "uv").mkdir(parents=True)
    (config / "uv" / "uv.toml").write_text(
        '[[index]]\nurl = "https://mirror.invalid/simple"\ndefault = true\n',
        encoding="utf-8",
    )
    environment = {
        key: value for key, value in os.environ.items() if not key.startswith("UV_")
    }
    environment.update(
        XDG_CONFIG_HOME=str(config),
        APPDATA=str(config),
        UV_CACHE_DIR=str(tmp_path / "cache"),
        UV_PYTHON_DOWNLOADS="never",
    )
    result = subprocess.run(
        ["uv", "lock", "--check", "--offline", "--python", sys.executable],
        cwd=project,
        env=environment,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    assert (project / "uv.lock").read_bytes() == lock_before
