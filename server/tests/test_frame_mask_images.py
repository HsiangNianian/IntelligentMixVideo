"""图片蒙版的上传、持久引用与真实 PNG 回归；运行 uv run --locked pytest tests/test_frame_mask_images.py。"""

from copy import deepcopy
from hashlib import sha256
from io import BytesIO
import json
from types import SimpleNamespace

from fastapi import HTTPException
import httpx
from PIL import Image
import pytest
from sqlalchemy import select

from server.template import images, store
from server.video_composition import frame_mask
from .template_wire import detail_template, post_template, saved_template


def picture(size=(90, 160), color=(200, 80, 40, 128), format="PNG", **kwargs):
    """在内存生成真实图片，默认含半透明像素。"""
    output = BytesIO()
    image = Image.new("RGB" if format == "JPEG" else "RGBA", size, color[:3] if format == "JPEG" else color)
    image.save(output, format, **kwargs)
    return output.getvalue()


@pytest.fixture
def image_store(monkeypatch):
    """只替换外部对象存储，上传仍执行真实解码与 PNG 编码；已上传内容不随模板更新删除。"""
    objects = {}
    monkeypatch.setattr(images, "ZosSettings", lambda: None)

    def upload(files, settings, timeout):
        """按实际上传路径保存字节，供预览与合成读取。"""
        path, key, mime = files[0]
        assert mime == "image/png"
        objects[key.rsplit("/", 1)[1][:-4]] = path.read_bytes()
        return [f"https://storage.test/{key}"]

    def read(image_id):
        """丢失图片明确返回 404，不代替成颜色。"""
        if image_id not in objects:
            raise HTTPException(404, "蒙版图片不存在，请重新上传")
        return objects[image_id]

    monkeypatch.setattr(images, "upload_public", upload)
    monkeypatch.setattr(images, "read_image", read)
    monkeypatch.setattr(frame_mask, "read_image", read)
    return objects


@pytest.mark.parametrize("format", ["PNG", "JPEG", "WEBP"])
def test_upload_still_image_and_read(client, image_store, format):
    """三个静态格式统一返回哈希引用与可读取 PNG，保留尺寸和可用透明度。"""
    response = client.post("/template/frame-mask-images", files={"file": ("image", picture(format=format))})
    assert response.status_code == 201, response.text
    image_id = response.json()["imageId"]
    assert sha256(image_store[image_id]).hexdigest() == image_id
    preview = client.get(f"/template/frame-mask-images/{image_id}")
    assert preview.status_code == 200 and preview.headers["content-type"] == "image/png"
    assert "immutable" in preview.headers["cache-control"]
    with Image.open(BytesIO(preview.content)) as image:
        assert image.size == (90, 160) and image.mode == "RGBA"
        assert image.getpixel((20, 20))[3] == (255 if format == "JPEG" else 128)


@pytest.mark.parametrize("origin", [None, "https://untrusted.test", "http://localhost:52182", "http://localhost:52183"])
def test_mask_image_cache_varies_by_origin(client, image_store, origin):
    """每份 PNG 缓存都区分来源，只有允许的桌面来源可跨域读取。"""
    image_id = images.save_image(picture())
    response = client.get(f"/template/frame-mask-images/{image_id}", headers={"Origin": origin} if origin else {})
    assert response.status_code == 200 and response.content == image_store[image_id]
    assert response.headers.get("vary") == "Origin"
    assert "immutable" in response.headers["cache-control"]
    if origin and origin.startswith("http://localhost:"):
        assert response.headers["access-control-allow-origin"] == origin
    else:
        assert "access-control-allow-origin" not in response.headers


def test_upload_limits_animation_invalid_and_storage_failure(client, image_store, monkeypatch):
    """超限、损坏和动图不写存储；存储故障返回 503 而不是成功引用。"""
    monkeypatch.setattr(images, "MAX_IMAGE_BYTES", 512)
    too_large = client.post("/template/frame-mask-images", files={"file": ("large.png", b"x" * 513)})
    assert too_large.status_code == 413
    monkeypatch.setattr(images, "MAX_IMAGE_PIXELS", 100)
    too_many = client.post("/template/frame-mask-images", files={"file": ("large.png", picture((11, 10)))})
    assert too_many.status_code == 422
    for payload in (b"broken", picture((3, 3), format="GIF"), picture((3, 3), save_all=True,
                    append_images=[Image.new("RGBA", (3, 3), "blue")], duration=100)):
        assert client.post("/template/frame-mask-images", files={"file": ("image.png", payload)}).status_code == 422
    assert not image_store

    def fail(*args):
        """模拟外部上传故障。"""
        raise OSError("storage unavailable")

    monkeypatch.setattr(images, "upload_public", fail)
    assert client.post("/template/frame-mask-images", files={"file": ("image.png", picture((3, 3)))}).status_code == 503


def test_upload_preserves_resolution_and_exif_orientation(image_store):
    """旧上传不缩小高分辨率照片，先转正再按原比例居中裁剪。"""
    large = images.save_image(picture((1242, 2208)))
    with Image.open(BytesIO(image_store[large])) as image:
        assert image.size == (1242, 2208)
    exif = Image.Exif()
    exif[274] = 6
    exif[315] = "private metadata"
    rotated = images.save_image(picture((30, 50), format="JPEG", exif=exif))
    with Image.open(BytesIO(image_store[rotated])) as image:
        assert image.size == (17, 30) and not image.getexif()


def test_legacy_center_crop_and_explicit_whole_image(client, image_store):
    """同一横图，旧客户端得到原有的 9:16 中心区域，显式整图上传保留左右边缘。"""
    source = Image.new("RGBA", (160, 90), "red")
    source.paste((0, 0, 255, 128), (54, 0, 105, 90))
    content = BytesIO()
    source.save(content, format="PNG")
    files = {"file": ("banner.png", content.getvalue())}
    legacy = client.post("/template/frame-mask-images", files=files)
    assert legacy.status_code == 201 and set(legacy.json()) == {"imageId"}
    with Image.open(BytesIO(image_store[legacy.json()["imageId"]])) as image:
        assert image.size == (51, 90) and image.getcolors() == [(51 * 90, (0, 0, 255, 128))]
    whole = client.post("/template/frame-mask-images/crop", files=files,
                        data={"crop": json.dumps({"x": 0, "y": 0, "width": 160, "height": 90})})
    assert whole.status_code == 201 and whole.json()["cropped"] is True
    with Image.open(BytesIO(image_store[whole.json()["imageId"]])) as image:
        assert image.size == source.size and image.tobytes() == source.tobytes()


@pytest.mark.parametrize("path", ["/template/frame-mask-images/crop", "/template/frame-mask-images"])
def test_upload_crops_after_orientation(client, image_store, path):
    """竖向 JPEG 旋转后才有右侧这块横向选区；只发布原分辨率选区，不保留拍摄信息。"""
    exif = Image.Exif()
    exif[274] = 6
    source = Image.new("RGB", (30, 100), "red")
    source.paste("blue", (10, 0, 30, 60))
    source.paste("green", (10, 0, 20, 20))
    content = BytesIO()
    source.save(content, format="JPEG", quality=97, exif=exif)
    response = client.post(path, files={"file": ("portrait.jpg", content.getvalue())},
                           data={"crop": json.dumps({"x": 40, "y": 10, "width": 60, "height": 20})})
    assert response.status_code == 201, response.text
    assert response.json()["cropped"] is True and len(image_store) == 1
    with Image.open(BytesIO(image_store[response.json()["imageId"]])) as image:
        assert image.size == (60, 20) and not image.getexif()
        # 从解码后的 JPEG 取对应像素，避免有损压缩引起的色差。
        with Image.open(content) as original:
            assert image.getpixel((50, 5))[:3] == original.getpixel((15, 9))
            assert image.getpixel((5, 15))[:3] == original.getpixel((25, 54))


@pytest.mark.parametrize("invalid", [None, {"x": -1}, {"width": 0}, {"height": 11}, {"x": 1.5}, {"y": 1}])
def test_bad_crop_does_not_publish(client, image_store, invalid):
    """裁剪接口不接受缺失、越界、空或小数选区，拒绝前不写入对象存储。"""
    crop = {"x": 0, "y": 0, "width": 30, "height": 10, **(invalid or {})}
    response = client.post("/template/frame-mask-images/crop", files={"file": ("source.png", picture((30, 10)))},
                           data={} if invalid is None else {"crop": json.dumps(crop)})
    assert response.status_code == 422 and not image_store


def test_image_reference_roundtrip_clear_and_frozen_copy(client, template_payload, image_store):
    """旧客户端省略保留图片，显式空值清除；停用保留，替换不改冻结快照及旧图片。"""
    first = client.post("/template/frame-mask-images", files={"file": ("one.png", picture())}).json()["imageId"]
    second = client.post("/template/frame-mask-images", files={"file": ("two.png", picture(color=(40, 80, 200, 255)))}).json()["imageId"]
    mask = {"top": {"enabled": True, "height": 20, "color": "#112233", "imageId": first, "imageFit": "cover"},
            "bottom": {"enabled": False, "height": 0, "color": "#112233", "imageId": second}}
    response = post_template(client, {**template_payload, "frame_mask": mask})
    assert response.status_code == 201, response.text
    record = saved_template(response)
    template_id = record["template_id"]
    assert detail_template(client.get(f"/template/{template_id}"))["frame_mask"]["top"] == mask["top"]
    frozen = deepcopy(response.json()["template"]["frameMask"])
    payload = {**template_payload, "template_id": template_id}
    legacy = deepcopy(mask)
    del legacy["top"]["imageFit"]
    for bar in legacy.values():
        del bar["imageId"]
    preserved = post_template(client, {**payload, "frame_mask": legacy})
    assert preserved.status_code == 200
    assert preserved.json()["template"]["frameMask"]["top"] == mask["top"]
    legacy["top"]["imageId"] = first
    assert post_template(client, {**payload, "frame_mask": legacy}).json()["template"]["frameMask"]["top"] == mask["top"]
    mask["top"]["imageFit"] = "stretch"
    assert post_template(client, {**payload, "frame_mask": mask}).status_code == 422
    del mask["top"]["imageFit"]
    mask["top"]["imageId"] = second
    changed = post_template(client, {**payload, "frame_mask": mask})
    assert changed.status_code == 200 and "imageFit" not in changed.json()["template"]["frameMask"]["top"]
    assert frozen["top"]["imageId"] == first and first in image_store
    mask["top"]["imageId"] = ""
    cleared = post_template(client, {**payload, "frame_mask": mask})
    assert cleared.status_code == 200 and cleared.json()["template"]["frameMask"]["top"]["imageId"] == ""
    assert cleared.json()["template"]["frameMask"]["bottom"]["imageId"] == second
    original = detail_template(client.get(f"/template/{template_id}"))
    mask["top"]["imageId"] = "https://untrusted.test/image.png"
    assert post_template(client, {**payload, "frame_mask": mask}).status_code == 422
    mask["top"]["imageId"] = "f" * 64
    assert post_template(client, {**payload, "frame_mask": mask}).status_code == 404
    assert detail_template(client.get(f"/template/{template_id}")) == original


def test_image_fit_survives_upgrade_and_legacy_writes(client, template_db, template_payload, image_store, monkeypatch):
    """旧库自动加列，同图两栏独立保存；旧服务端可读配置，换图或删除不会套用旧设置。"""
    first = images.save_image(picture())
    second = images.save_image(picture(color=(10, 20, 30, 255)))
    bar = {"enabled": True, "height": 20, "color": "#112233", "imageId": first}
    mask = {"top": {**bar, "imageFit": "cover"}, "bottom": {**bar, "imageFit": "contain"}}
    created = post_template(client, template_payload).json()["template"]
    key = created["templateId"]
    with template_db.begin() as connection:
        connection.exec_driver_sql("ALTER TABLE templates DROP COLUMN frame_mask_fits")
    monkeypatch.setattr(store, "_ready_engine", None)
    payload = {**template_payload, "template_id": key}
    saved = post_template(client, {**payload, "frame_mask": mask})
    assert saved.status_code == 200 and saved.json()["template"]["frameMask"] == mask
    assert post_template(client, payload).json()["template"]["frameMask"] == mask
    mask["top"]["imageFit"] = "contain"
    changed = post_template(client, {**payload, "frame_mask": mask}).json()["template"]
    assert changed["cover"]["revision"] != saved.json()["template"]["cover"]["revision"]
    with template_db.begin() as connection:
        config = connection.scalar(select(store.templates.c.configuration))
        assert config["frame_mask"] == {"top": bar, "bottom": bar}
        config["frame_mask"]["top"]["imageId"] = second
        connection.execute(store.templates.update().values(configuration=config))
    loaded = client.get(f"/template/{key}").json()["template"]["frameMask"]
    assert loaded == {"top": {**bar, "imageId": second}, "bottom": mask["bottom"]}
    assert post_template(client, {**payload, "frame_mask": {}}).status_code == 200
    with template_db.connect() as connection:
        assert connection.scalar(select(store.templates.c.frame_mask_fits)) is None


def test_image_selection_and_fit_after_height_change(client, monkeypatch, image_store):
    """只存原图右下部的选区。调高后铺满取中间，完整显示留透明边，旧任务仍按原布局。"""
    source = Image.new("RGBA", (300, 100), "green")
    source.paste((255, 0, 0, 128), (180, 60, 300, 100))
    source.paste("blue", (220, 60, 260, 100))
    content = BytesIO()
    source.save(content, format="PNG")
    response = client.post("/template/frame-mask-images/crop", files={"file": ("banner.png", content.getvalue())},
                           data={"crop": json.dumps({"x": 180, "y": 60, "width": 120, "height": 40})})
    assert response.status_code == 201, response.text
    image_id = response.json()["imageId"]
    with Image.open(BytesIO(image_store[image_id])) as cropped:
        assert cropped.size == (120, 40)
        assert cropped.getpixel((0, 0)) == cropped.getpixel((119, 39)) == (255, 0, 0, 128)
    outputs = []

    def upload(files, settings, timeout):
        """读取生成的真实 PNG，不连接 IMS 或 ZOS。"""
        with Image.open(files[0][0]) as image:
            outputs.append(image.copy())
        return ["https://storage.test/rendered.png"]

    monkeypatch.setattr(frame_mask, "upload_public", upload)
    bar = {"enabled": True, "height": 40, "color": "#ff0000", "imageId": image_id}
    mask = {"top": {**bar, "imageFit": "cover"}, "bottom": {**bar, "imageFit": "contain"}}
    assert frame_mask.upload_mask(mask, 120, 200, "task", None, 1, "test")
    image = outputs[-1]
    assert image.getpixel((0, 0)) == image.getpixel((119, 79)) == (255, 0, 0, 128)
    assert image.getpixel((25, 40)) == (0, 0, 255, 255)
    assert all(image.getpixel((60, y))[3] == 0 for y in (80, 139, 180, 199))
    assert image.getpixel((25, 140)) == image.getpixel((119, 179)) == (255, 0, 0, 128)
    assert image.getpixel((60, 179)) == (0, 0, 255, 255)
    mask["top"] = bar
    assert frame_mask.upload_mask(mask, 120, 200, "task", None, 1, "test")
    assert outputs[-1].getpixel((25, 40)) == (255, 0, 0, 128)
    mask["top"]["imageId"] = "0" * 64
    with pytest.raises(HTTPException):
        frame_mask.upload_mask(mask, 90, 160, "task", None, 1, "test")
    mask["top"]["enabled"] = False
    mask["bottom"]["height"] = 0
    assert frame_mask.upload_mask(mask, 90, 160, "task", None, 1, "test") is None


def test_read_checks_fixed_storage_and_content_hash(monkeypatch):
    """只读固定存储目录；损坏或缺失对象不返回成功图片。"""
    payload = picture()
    image_id = sha256(payload).hexdigest()
    monkeypatch.setattr(images, "ZosSettings", lambda: SimpleNamespace(zos_web_url="https://storage.test"))
    original = httpx.Client

    def response(request):
        """模拟对象存储的正常、缺失和损坏三种结果。"""
        assert str(request.url).startswith("https://storage.test/imv/template-mask/")
        if request.url.path.endswith(f"{image_id}.png"):
            return httpx.Response(200, content=payload)
        return httpx.Response(404 if request.url.path.endswith("0" * 64 + ".png") else 200, content=b"corrupt")

    monkeypatch.setattr(images.httpx, "Client", lambda **kwargs: original(transport=httpx.MockTransport(response), **kwargs))
    assert images.read_image(image_id) == payload
    for bad, status in [("0" * 64, 404), ("1" * 64, 503)]:
        with pytest.raises(HTTPException) as error:
            images.read_image(bad)
        assert error.value.status_code == status
