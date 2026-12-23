"""本地镜头素材 SHA-256 秒传检查与 ZOS 上传回归测试；执行 uv run --project server --locked pytest server/tests/test_video_composition_material_upload.py -v。"""

import hashlib
from io import BytesIO
from pathlib import Path
import shutil
import subprocess

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
import pytest

from server.video_composition import material_upload, zos
from server.video_composition.router import router


def _make_png_bytes() -> bytes:
    """生成最小合法 RGB PNG 图片字节，供上传与秒传去重测试使用。"""
    buf = BytesIO()
    Image.new("RGB", (64, 64), (220, 80, 40)).save(buf, format="PNG")
    return buf.getvalue()


def _make_mp4_bytes(path: Path) -> bytes:
    """用本机 FFmpeg 生成 1 秒合法 MP4 视频，供视频流时长校验测试使用。"""
    subprocess.run(
        [
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=24:d=1.0",
            "-c:v", "mpeg4", "-pix_fmt", "yuv420p", "-an", "-y", str(path),
        ],
        check=True,
    )
    return path.read_bytes()


def _test_client() -> TestClient:
    """构建仅挂载合成路由的轻量测试客户端。"""
    app = FastAPI()
    app.include_router(router)
    return TestClient(app)


def test_check_materials_batch_hit_miss_jpeg_normalization_and_validation(monkeypatch):
    """POST /materials/check 批量按 SHA-256 判重、规范化 jpeg→jpg，并拒绝非法扩展名或缺少 ZOS 配置。"""
    client = _test_client()
    hit_sha = "a" * 64
    miss_sha = "b" * 64
    expected_hit_key = f"imv/video_composition/materials/aa/{hit_sha}.jpg"
    checked_keys: list[tuple[str, int]] = []

    def fake_check(object_key: str, expected_size: int, settings, timeout: float):
        checked_keys.append((object_key, expected_size))
        if object_key == expected_hit_key:
            return f"https://oss.example.com/{object_key}"
        return None

    monkeypatch.setattr(material_upload, "ZosSettings", lambda: object())
    monkeypatch.setattr(zos, "check_public_object", fake_check)

    resp = client.post(
        "/api/v1/video-compositions/materials/check",
        json={
            "items": [
                {"sha256": hit_sha.upper(), "size": 1024, "ext": ".JPEG"},
                {"sha256": miss_sha, "size": 2048, "ext": "mp4"},
            ],
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body == {
        "items": [
            {
                "sha256": hit_sha,
                "exists": True,
                "fileUrl": f"https://oss.example.com/{expected_hit_key}",
                "type": "image",
            },
            {
                "sha256": miss_sha,
                "exists": False,
                "fileUrl": None,
                "type": "video",
            },
        ],
    }
    assert checked_keys == [
        (expected_hit_key, 1024),
        (f"imv/video_composition/materials/bb/{miss_sha}.mp4", 2048),
    ]

    # 非法扩展名或空列表返回 422。
    assert client.post("/api/v1/video-compositions/materials/check", json={"items": []}).status_code == 422
    assert (
        client.post(
            "/api/v1/video-compositions/materials/check",
            json={"items": [{"sha256": hit_sha, "size": 10, "ext": "exe"}]},
        ).status_code
        == 422
    )

    # ZOS 未配置返回 503。
    monkeypatch.setattr(material_upload, "ZosSettings", lambda: (_ for _ in ()).throw(RuntimeError("no zos")))
    assert (
        client.post(
            "/api/v1/video-compositions/materials/check",
            json={"items": [{"sha256": hit_sha, "size": 10, "ext": "png"}]},
        ).status_code
        == 503
    )


@pytest.mark.skipif(shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None, reason="需要本机 ffmpeg/ffprobe")
def test_upload_material_video_image_dedup_and_error_cases(tmp_path, monkeypatch):
    """POST /materials 校验视频/图片与 SHA-256，首次上传后二次同内容自动复用，异常返回 422/413/503。"""
    client = _test_client()
    stored: dict[str, int] = {}

    def fake_upload_if_absent(path: Path, key: str, content_type: str, settings, timeout: float):
        reused = key in stored and stored[key] == path.stat().st_size
        stored[key] = path.stat().st_size
        return f"https://oss.example.com/{key}", reused

    monkeypatch.setattr(material_upload, "ZosSettings", lambda: object())
    monkeypatch.setattr(zos, "upload_public_if_absent", fake_upload_if_absent)

    # 1. 合法 MP4 视频首次上传 + 相同文件二次上传命中去重。
    mp4_bytes = _make_mp4_bytes(tmp_path / "shot.mp4")
    mp4_sha = hashlib.sha256(mp4_bytes).hexdigest()
    first_vid = client.post(
        "/api/v1/video-compositions/materials",
        files={"file": ("shot1.mp4", mp4_bytes, "video/mp4")},
        data={"sha256": mp4_sha},
    )
    assert first_vid.status_code == 201
    vid_body = first_vid.json()
    assert vid_body == {
        "fileUrl": f"https://oss.example.com/imv/video_composition/materials/{mp4_sha[:2]}/{mp4_sha}.mp4",
        "type": "video",
        "sha256": mp4_sha,
        "bytes": len(mp4_bytes),
        "reused": False,
    }

    second_vid = client.post(
        "/api/v1/video-compositions/materials",
        files={"file": ("renamed_copy.mp4", mp4_bytes, "video/mp4")},
    )
    assert second_vid.status_code == 201
    assert second_vid.json()["fileUrl"] == vid_body["fileUrl"]
    assert second_vid.json()["reused"] is True

    # 2. 合法 PNG 图片上传。
    png_bytes = _make_png_bytes()
    png_sha = hashlib.sha256(png_bytes).hexdigest()
    img_resp = client.post(
        "/api/v1/video-compositions/materials",
        files={"file": ("frame.png", png_bytes, "image/png")},
    )
    assert img_resp.status_code == 201
    assert img_resp.json()["type"] == "image"
    assert img_resp.json()["sha256"] == png_sha
    assert img_resp.json()["reused"] is False

    # 2.5 扩展名与实际编码格式/容器不匹配返回 422（PNG 改名 .jpg、AVI 改名 .mp4）。
    png_as_jpg = client.post(
        "/api/v1/video-compositions/materials",
        files={"file": ("spoof.jpg", png_bytes, "image/jpeg")},
    )
    assert png_as_jpg.status_code == 422
    assert "不一致" in png_as_jpg.json()["detail"]

    avi_path = tmp_path / "sample.avi"
    subprocess.run(
        [
            "ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=0.5",
            "-c:v", "mpeg4", str(avi_path),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    avi_as_mp4 = client.post(
        "/api/v1/video-compositions/materials",
        files={"file": ("spoof.mp4", avi_path.read_bytes(), "video/mp4")},
    )
    assert avi_as_mp4.status_code == 422
    assert "不一致" in avi_as_mp4.json()["detail"]

    # 2.6 流式 multipart 超出上限在进入 upload_material 前提前返回 413。
    from server.video_composition import router as router_mod

    called = False
    orig_upload = material_upload.upload_material

    async def spy_upload(*args, **kwargs):
        nonlocal called
        called = True
        return await orig_upload(*args, **kwargs)

    monkeypatch.setattr(material_upload, "upload_material", spy_upload)
    monkeypatch.setattr(material_upload, "MAX_MATERIAL_BYTES", 64)
    monkeypatch.setattr(router_mod, "MAX_MULTIPART_OVERHEAD_BYTES", 64)

    def streamed():
        yield b"--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"big.mp4\"\r\nContent-Type: video/mp4\r\n\r\n"
        yield b"x" * 200
        yield b"\r\n--b--\r\n"

    too_big = client.post(
        "/api/v1/video-compositions/materials",
        content=streamed(),
        headers={"Content-Type": "multipart/form-data; boundary=b"},
    )
    assert too_big.status_code == 413
    assert called is False
    monkeypatch.setattr(material_upload, "upload_material", orig_upload)
    monkeypatch.setattr(material_upload, "MAX_MATERIAL_BYTES", 200 * 1024 * 1024)
    monkeypatch.setattr(router_mod, "MAX_MULTIPART_OVERHEAD_BYTES", 2 * 1024 * 1024)

    # 3. 摘要不匹配、伪造内容、空文件、非法扩展名均返回 422。
    mismatch = client.post(
        "/api/v1/video-compositions/materials",
        files={"file": ("frame.png", png_bytes, "image/png")},
        data={"sha256": "0" * 64},
    )
    assert mismatch.status_code == 422
    spoofed = client.post(
        "/api/v1/video-compositions/materials",
        files={"file": ("fake.png", b"not-a-png", "image/png")},
    )
    assert spoofed.status_code == 422
    spoofed_vid = client.post(
        "/api/v1/video-compositions/materials",
        files={"file": ("fake.mp4", b"not-an-mp4", "video/mp4")},
    )
    assert spoofed_vid.status_code == 422
    empty = client.post(
        "/api/v1/video-compositions/materials",
        files={"file": ("empty.mp4", b"", "video/mp4")},
    )
    assert empty.status_code == 422
    bad_ext = client.post(
        "/api/v1/video-compositions/materials",
        files={"file": ("script.sh", b"#!/bin/sh", "text/plain")},
    )
    assert bad_ext.status_code == 422

    # 4. 超出大小限制返回 413。
    monkeypatch.setattr(material_upload, "MAX_MATERIAL_BYTES", 16)
    huge = client.post(
        "/api/v1/video-compositions/materials",
        files={"file": ("huge.png", png_bytes, "image/png")},
    )
    assert huge.status_code == 413

    # 5. ZOS 未配置返回 503。
    monkeypatch.setattr(material_upload, "ZosSettings", lambda: (_ for _ in ()).throw(RuntimeError("no zos")))
    unavail = client.post(
        "/api/v1/video-compositions/materials",
        files={"file": ("frame.png", png_bytes, "image/png")},
    )
    assert unavail.status_code == 503


def test_material_decodes_jpeg_before_publishing(monkeypatch):
    """完整 JPEG 可入库，头部可读但像素不完整的截断文件返回 422，且不写 ZOS。"""
    client = _test_client()
    buffer = BytesIO()
    Image.new("RGB", (160, 160), (135, 71, 30)).save(buffer, format="JPEG")
    jpeg = buffer.getvalue()
    published = []

    def publish(path, key, content_type, settings, timeout):
        """记录实际交付给存储的字节，隔离远端服务。"""
        published.append(path.read_bytes())
        return f"https://oss.example.com/{key}", False

    monkeypatch.setattr(material_upload, "ZosSettings", lambda: object())
    monkeypatch.setattr(zos, "upload_public_if_absent", publish)
    url = "/api/v1/video-compositions/materials"
    valid = client.post(url, files={"file": ("frame.jpg", jpeg, "image/jpeg")})
    assert valid.status_code == 201
    assert valid.json()["type"] == "image"
    incomplete = client.post(url, files={"file": ("broken.jpg", jpeg[:-180], "image/jpeg")})
    assert incomplete.status_code == 422
    assert "图片素材校验失败" in incomplete.json()["detail"]
    assert published == [jpeg]
