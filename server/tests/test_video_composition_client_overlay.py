"""客户端透明叠加视频（overlayUrl）管线回归：URL 校验、Alpha 核验、无损重封装与服务组装。"""

from copy import deepcopy
from pathlib import Path
import shutil
import subprocess
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError

from server.video_composition import client_overlay, execution_log, ims, media, public_http, remotion, service, store, subtitle_capacity, zos
from server.video_composition.errors import CompositionError
from server.video_composition.schema import CompositionRequest


def _make_sample_video(path: Path, *, codec: str, pix_fmt: str, duration: float = 1.5, extra: list[str] | None = None) -> None:
    """用本机 FFmpeg 生成极小样本视频，供真实无损重封装与探针测试。"""
    command = [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", f"color=c=red@0.5:s=64x64:r=30:d={duration}",
        "-vf", f"format={pix_fmt}",
        "-c:v", codec, *(extra or []),
        "-pix_fmt", pix_fmt, "-an", "-y", str(path),
    ]
    subprocess.run(command, check=True)


def _mock_public_client(file_bytes: bytes | None = None, *, status_code: int = 200, headers: dict | None = None, error: Exception | None = None):
    """构造返回指定字节流或异常的离线 httpx 客户端，绕过真实外网与 DNS。"""
    response_headers = {"Content-Length": str(len(file_bytes))} if file_bytes is not None else {}
    if headers:
        response_headers.update(headers)

    def handler(request: httpx.Request) -> httpx.Response:
        if error is not None:
            raise error
        return httpx.Response(status_code, headers=response_headers, content=file_bytes or b"")

    return lambda timeout: httpx.AsyncClient(transport=httpx.MockTransport(handler), timeout=timeout)


def test_overlay_url_schema_validation():
    """overlayUrl 接受公网直链、空串归一化为 None，并拒绝私网与非法地址。"""
    base = {
        "styleId": str(uuid4()),
        "materials": [{"fileUrl": "https://cdn.example.com/bg.mp4", "type": "video"}],
        "processRules": {"videoDuration": 5},
    }
    valid = CompositionRequest.model_validate({**base, "overlayUrl": "https://oss.example.com/overlays/a.webm?sig=1"})
    assert valid.overlay_url == "https://oss.example.com/overlays/a.webm?sig=1"

    empty = CompositionRequest.model_validate({**base, "overlayUrl": ""})
    assert empty.overlay_url is None

    for bad in (
        "http://127.0.0.1:8080/a.webm",
        "http://localhost/a.webm",
        "https://192.168.1.10/a.webm",
        "https://user:pass@oss.example.com/a.webm",
        "https://oss.example.com/a.webm#frag",
        "https://oss.example.com/a b.webm",
    ):
        with pytest.raises(ValidationError):
            CompositionRequest.model_validate({**base, "overlayUrl": bad})


@pytest.mark.anyio
async def test_overlay_url_skips_server_remotion_environment_and_subtitle_capacity(composition_case, monkeypatch):
    """携带 overlayUrl 时跳过服务端 Remotion 隔离环境检查与浏览器字幕容量测量。"""
    from generated.imv.sprite.v1 import sprite_pb2 as pb
    from google.protobuf.json_format import MessageToDict

    sprite = pb.PublishedSprite(sprite_id=str(uuid4()), kind=pb.SPRITE_KIND_TEXT, tsx_code="export default () => null;",
                                code_sha256="0" * 64, config_schema_json="{}", default_config_json="{}",
                                canvas=pb.SpriteCanvas(width=1080, height=1920, fps=30, preview_frames=90))
    data = {
        "request": {**composition_case["request"], "overlayUrl": "https://oss.example.com/client/overlay.webm"},
        "template": deepcopy(composition_case["template"]),
        "output": {"width": 1080, "height": 1920, "fps": 30},
        "remotion": {
            "revision": "1",
            "placements": [{"id": "sub", "sprite_id": sprite.sprite_id, "text_target": "subtitle", "language": "zh", "editor": {}}],
            "assets": {sprite.sprite_id: MessageToDict(sprite, preserving_proto_field_name=True)},
        },
    }

    async def should_not_run(*args, **kwargs):
        raise AssertionError("携带 overlayUrl 时不应初始化服务端 Remotion 或启动浏览器测量")

    monkeypatch.setattr(remotion, "sprite_runtime", should_not_run)
    monkeypatch.setattr(subtitle_capacity, "remotion_capacities", should_not_run)

    await remotion.require_environment(data)
    diagnostics = {}
    limit = await subtitle_capacity.calculate("task-1", data, diagnostics=diagnostics)
    assert limit == 8
    assert "overlayUrl" in diagnostics["reason"]


@pytest.mark.anyio
@pytest.mark.skipif(shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None, reason="需要本机 ffmpeg/ffprobe")
async def test_client_overlay_prepare_remuxes_alpha_webm_and_uploads(tmp_path, monkeypatch):
    """真实 VP9+Alpha WebM 经无损重封装补齐元数据、校验透明通道并上传 ZOS，时长按目标裁剪。"""
    source = tmp_path / "client.webm"
    _make_sample_video(source, codec="libvpx-vp9", pix_fmt="yuva420p", duration=2.0, extra=["-auto-alt-ref", "0", "-b:v", "200k"])
    raw_bytes = source.read_bytes()

    uploaded = {}

    def fake_upload(files, settings, timeout):
        path, key, content_type = files[0]
        uploaded["key"] = key
        uploaded["content_type"] = content_type
        uploaded["bytes"] = path.read_bytes()
        # 验证重封装产物保留了 VP9 + yuva420p + alpha_mode=1 且具备有效流时长。
        probe = subprocess.run(
            ["ffprobe", "-v", "error", "-c:v", "libvpx-vp9", "-select_streams", "v:0",
             "-show_entries", "format=duration:stream=codec_name,pix_fmt,duration:stream_tags", "-of", "json", str(path)],
            check=True, capture_output=True, text=True,
        )
        uploaded["probe"] = probe.stdout
        return [f"https://oss.example.com/{key}"]

    monkeypatch.setattr(public_http, "client", _mock_public_client(raw_bytes))
    monkeypatch.setattr(zos, "upload_public", fake_upload)
    monkeypatch.setattr(client_overlay, "ZosSettings", lambda: object())

    logs = []

    async def capture_log(event, **details):
        logs.append((event, details))

    data = {
        "request": {"overlayUrl": "https://cdn.example.com/mobile/overlay.webm"},
        "duration_ms": 1200,
        "output": {"width": 1080, "height": 1920, "fps": 30},
    }
    result = await client_overlay.prepare("task-alpha", data, 30, log=capture_log)

    assert result["video_url"] == "https://oss.example.com/imv/video_composition/task-alpha/overlay.webm"
    assert result["source"] == "client_overlay"
    assert result["width"] == 64 and result["height"] == 64
    assert result["duration"] == pytest.approx(1.2)
    assert result["frames"] == 36
    assert uploaded["content_type"] == "video/webm"
    assert '"pix_fmt": "yuva420p"' in uploaded["probe"]
    assert '"alpha_mode": "1"' in uploaded["probe"].lower()
    assert any(event == "step_finished" and details.get("step") == "client_overlay_remux" for event, details in logs)
    assert any(event == "step_finished" and details.get("step") == "remotion_upload" for event, details in logs)


@pytest.mark.anyio
@pytest.mark.skipif(shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None, reason="需要本机 ffmpeg/ffprobe")
async def test_client_overlay_rejects_opaque_webm_and_non_webm(tmp_path, monkeypatch):
    """缺少透明通道的 VP9 WebM 与 MP4 容器均以 overlay_invalid 拒绝。"""
    opaque = tmp_path / "opaque.webm"
    _make_sample_video(opaque, codec="libvpx-vp9", pix_fmt="yuv420p", duration=0.5, extra=["-b:v", "100k"])
    mp4 = tmp_path / "clip.mp4"
    _make_sample_video(mp4, codec="mpeg4", pix_fmt="yuv420p", duration=0.5)

    data = {
        "request": {"overlayUrl": "https://cdn.example.com/mobile/bad.webm"},
        "duration_ms": 1000,
        "output": {"width": 1080, "height": 1920, "fps": 30},
    }

    for sample in (opaque, mp4):
        monkeypatch.setattr(public_http, "client", _mock_public_client(sample.read_bytes()))
        with pytest.raises(CompositionError) as caught:
            await client_overlay.prepare("task-bad", data, 30)
        assert caught.value.error["code"] == "overlay_invalid"


@pytest.mark.anyio
async def test_client_overlay_download_errors_and_size_limit(monkeypatch):
    """下载失败报 overlay_download_failed，超出体积上限报 overlay_invalid。"""
    data = {
        "request": {"overlayUrl": "https://cdn.example.com/mobile/overlay.webm"},
        "duration_ms": 1000,
        "output": {"width": 1080, "height": 1920, "fps": 30},
    }

    monkeypatch.setattr(public_http, "client", _mock_public_client(status_code=404))
    with pytest.raises(CompositionError) as caught:
        await client_overlay.prepare("task-404", data, 30)
    assert caught.value.error["code"] == "overlay_download_failed"

    monkeypatch.setattr(
        public_http, "client",
        _mock_public_client(b"x", headers={"Content-Length": str(client_overlay.MAX_OVERLAY_BYTES + 1)}),
    )
    with pytest.raises(CompositionError) as caught:
        await client_overlay.prepare("task-huge", data, 30)
    assert caught.value.error["code"] == "overlay_invalid"


@pytest.mark.anyio
async def test_assemble_uses_client_overlay_and_logs_under_remotion_module(
    composition_case, composition_runtime, composition_logs, monkeypatch,
):
    """组装阶段检测到 overlayUrl 时跳过服务端 Remotion 渲染，将叠加轨写入 IMS 且归入 remotion 日志模块。"""
    store.initialize_schema()
    request = {
        "styleId": composition_case["request"]["styleId"],
        "overlayUrl": "https://cdn.example.com/mobile/overlay.webm",
        "materials": [{"fileUrl": "https://cdn.example.com/bg.mp4", "type": "video"}],
        "processRules": {"videoDuration": 5},
    }
    record = store.create(request, composition_runtime.settings.output())
    record = store.advance(
        record, "assembling",
        template=composition_case["template"],
        duration_ms=5000,
        material_durations=[5.0],
        remotion={"revision": "1", "placements": [], "assets": {}},
    )

    calls = []

    async def fake_prepare(task_id, data, timeout, *, log=None):
        calls.append(task_id)
        if log:
            await log("step_finished", step="client_overlay_remux", output={"codec": "vp9", "pix_fmt": "yuva420p"})
        return {
            "video_url": f"https://oss.example.com/imv/video_composition/{task_id}/overlay.webm",
            "duration": 5.0, "width": 1080, "height": 1920, "fps": 30.0, "frames": 150,
            "source": "client_overlay",
        }

    async def fail_remotion_render(*args, **kwargs):
        raise AssertionError("携带 overlayUrl 时不应调用服务端 remotion.render")

    async def fake_storage(self):
        return "outin-bucket.oss-cn-shanghai.aliyuncs.com"

    monkeypatch.setattr(client_overlay, "prepare", fake_prepare)
    monkeypatch.setattr(remotion, "render", fail_remotion_render)
    monkeypatch.setattr(ims.IMS, "storage_location", fake_storage)

    job = service.Job(composition_runtime, record, composition_runtime.settings)
    await job.assemble()

    assert calls == [record["task_id"]]
    saved = store.get(record["task_id"])
    assert saved["stage"] == "submitting"
    assert saved["data"]["remotion_result"]["source"] == "client_overlay"
    overlay_track = saved["data"]["timeline"]["VideoTracks"][-1]["VideoTrackClips"][0]
    assert overlay_track["MediaURL"] == f"https://oss.example.com/imv/video_composition/{record['task_id']}/overlay.webm"
    assert overlay_track["TimelineIn"] == 0 and overlay_track["TimelineOut"] == 5.0

    # 验证日志严格归类在已有 9 个模块内，且客户端叠加步骤写入 remotion 模块。
    columns = execution_log.expand_columns(composition_logs(record["task_id"], raw=True)[0])
    assert set(columns.keys()) == set(execution_log.MODULES)
    assert any(item["action"] == "client_overlay.step_finished" for item in columns["remotion"]["execute_log"])
    assert any(item["action"] == "client_overlay_remux.step_finished" for item in columns["remotion"]["execute_log"])


@pytest.mark.anyio
async def test_assemble_reuses_persisted_client_overlay_result(composition_case, composition_runtime, monkeypatch):
    """恢复已持久化 remotion_result 的 overlayUrl 任务时，直接复用不重复下载或重封装。"""
    store.initialize_schema()
    request = {
        "styleId": composition_case["request"]["styleId"],
        "overlayUrl": "https://cdn.example.com/mobile/overlay.webm",
        "materials": [{"fileUrl": "https://cdn.example.com/bg.mp4", "type": "video"}],
        "processRules": {"videoDuration": 5},
    }
    record = store.create(request, composition_runtime.settings.output())
    cached = {
        "video_url": "https://oss.example.com/imv/video_composition/cached/overlay.webm",
        "duration": 5.0, "width": 1080, "height": 1920, "fps": 30.0, "frames": 150,
        "source": "client_overlay",
    }
    record = store.advance(
        record, "assembling",
        template=composition_case["template"],
        duration_ms=5000,
        material_durations=[5.0],
        remotion={"revision": "1", "placements": [], "assets": {}},
        remotion_result=cached,
    )

    async def fail_prepare(*args, **kwargs):
        raise AssertionError("已有 remotion_result 时不应重复执行 client_overlay.prepare")

    async def fake_storage(self):
        return "outin-bucket.oss-cn-shanghai.aliyuncs.com"

    monkeypatch.setattr(client_overlay, "prepare", fail_prepare)
    monkeypatch.setattr(ims.IMS, "storage_location", fake_storage)

    await service.Job(composition_runtime, record, composition_runtime.settings).assemble()
    saved = store.get(record["task_id"])
    assert saved["stage"] == "submitting"
    assert saved["data"]["timeline"]["VideoTracks"][-1]["VideoTrackClips"][0]["MediaURL"] == cached["video_url"]


@pytest.mark.anyio
async def test_client_overlay_rejects_oversized_dimensions_and_duration_before_libvpx_decode(tmp_path, monkeypatch):
    """异常超大分辨率或超长时长的 WebM 在调用 libvpx 解码前即被拒绝。"""
    sample = tmp_path / "dummy.webm"
    sample.write_bytes(b"webm")
    calls = []

    async def fake_probe(path, timeout, *options):
        calls.append(options)
        if "-c:v" in options:
            raise AssertionError("尺寸或时长超限时不应继续启动 libvpx 解码探测")
        return {
            "format": {"format_name": "matroska,webm", "duration": "5.0"},
            "streams": [{"index": 0, "codec_type": "video", "codec_name": "vp9", "width": 8192, "height": 4320}],
        }

    monkeypatch.setattr(client_overlay, "_bounded_ffprobe_json", fake_probe)
    with pytest.raises(CompositionError) as caught:
        await client_overlay._probe_alpha_stream(sample, 30, fallback_fps=30)
    assert caught.value.error["code"] == "overlay_invalid"
    assert len(calls) == 1

    calls.clear()

    async def fake_probe_long(path, timeout, *options):
        calls.append(options)
        if "-c:v" in options:
            raise AssertionError("超长时长不应继续启动 libvpx 解码探测")
        return {
            "format": {"format_name": "matroska,webm", "duration": str(client_overlay.MAX_OVERLAY_DURATION_SECONDS + 1)},
            "streams": [{"index": 0, "codec_type": "video", "codec_name": "vp9", "width": 1080, "height": 1920}],
        }

    monkeypatch.setattr(client_overlay, "_bounded_ffprobe_json", fake_probe_long)
    with pytest.raises(CompositionError) as caught_long:
        await client_overlay._probe_alpha_stream(sample, 30, fallback_fps=30)
    assert caught_long.value.error["code"] == "overlay_invalid"
    assert len(calls) == 1


def test_preflight_requires_libvpx_decoders_for_overlay_url(monkeypatch):
    """携带 overlayUrl 时在 preflight 阶段校验 libvpx-vp9/libvpx 解码器支持，缺失立即报错。"""
    client_overlay.require_libvpx_decoders.cache_clear()
    req = CompositionRequest.model_validate({
        "styleId": str(uuid4()),
        "overlayUrl": "https://cdn.example.com/overlay.webm",
        "materials": [{"fileUrl": "https://cdn.example.com/bg.jpg", "type": "image"}],
        "processRules": {"videoDuration": 5},
    })
    monkeypatch.setattr(service, "render_preflight", lambda config=None: object())
    monkeypatch.setattr(client_overlay.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(
        client_overlay.subprocess, "run",
        lambda *args, **kwargs: subprocess.CompletedProcess(args[0], 0, stdout=" V..... h264\n", stderr=""),
    )
    with pytest.raises(RuntimeError, match="libvpx"):
        service.preflight(req)
    client_overlay.require_libvpx_decoders.cache_clear()


@pytest.mark.anyio
async def test_overlay_tasks_use_isolated_db_status_and_idempotent_request_id(
    composition_case, composition_runtime, monkeypatch,
):
    """overlayUrl 任务写入 ovl_ 前缀状态与旧 worker 隔离；携带 requestId 时幂等去重且冲突返回 409。"""
    from fastapi import HTTPException
    from sqlalchemy import select

    store.initialize_schema()
    monkeypatch.setattr(service, "preflight", lambda req, cfg=None: composition_runtime.settings)

    request_id = str(uuid4())
    raw = {
        "requestId": request_id,
        "styleId": composition_case["request"]["styleId"],
        "overlayUrl": "https://cdn.example.com/mobile/overlay.webm",
        "materials": [{"fileUrl": "https://cdn.example.com/bg.jpg", "type": "image"}],
        "processRules": {"videoDuration": 5},
    }
    payload = CompositionRequest.model_validate(raw)
    first = await composition_runtime.accept_composition(payload, "https://api.example.com", raw)
    second = await composition_runtime.accept_composition(payload, "https://api.example.com", raw)
    assert first["task_id"] == second["task_id"]
    assert first["status"] == "queued"

    # 数据库底层 status 使用 ovl_queued，防止旧版工作进程误领并丢弃 overlayUrl。
    with store.get_engine().connect() as conn:
        raw_status = conn.execute(select(store.tasks.c.status).where(store.tasks.c.task_id == first["task_id"])).scalar_one()
    assert raw_status == "ovl_queued"
    assert any(item["task_id"] == first["task_id"] and item["status"] == "queued" for item in store.pending([], 10))

    # 同一 requestId 换不同输入返回 409。
    conflict_raw = {**raw, "processRules": {"videoDuration": 10}}
    with pytest.raises(HTTPException) as exc_info:
        await composition_runtime.accept_composition(CompositionRequest.model_validate(conflict_raw), "https://api.example.com", conflict_raw)
    assert exc_info.value.status_code == 409


@pytest.mark.anyio
async def test_assemble_extends_single_image_background_for_overlay_url(
    composition_case, composition_runtime, monkeypatch,
):
    """携带 overlayUrl 的纯素材无声模式使用单张图片底片时，自动延长图片至目标时长（如 5 秒）。"""
    store.initialize_schema()
    request = {
        "styleId": composition_case["request"]["styleId"],
        "overlayUrl": "https://cdn.example.com/mobile/overlay.webm",
        "materials": [{"fileUrl": "https://cdn.example.com/bg.jpg", "type": "image"}],
        "processRules": {"videoDuration": 5},
    }
    record = store.create(request, composition_runtime.settings.output())
    record = store.advance(
        record, "assembling",
        template=composition_case["template"],
        duration_ms=5000,
        remotion={"revision": "1", "placements": [], "assets": {}},
        remotion_result={
            "video_url": "https://oss.example.com/imv/video_composition/img-bg/overlay.webm",
            "duration": 5.0, "width": 1080, "height": 1920, "fps": 30.0, "frames": 150,
            "source": "client_overlay",
        },
    )

    async def fake_storage(self):
        return "outin-bucket.oss-cn-shanghai.aliyuncs.com"

    monkeypatch.setattr(ims.IMS, "storage_location", fake_storage)
    await service.Job(composition_runtime, record, composition_runtime.settings).assemble()
    saved = store.get(record["task_id"])
    assert saved["stage"] == "submitting"
    assert saved["data"]["material_durations"] == [5.0]
    bg_clip = saved["data"]["timeline"]["VideoTracks"][0]["VideoTrackClips"][0]
    assert bg_clip["Type"] == "Image" and bg_clip["TimelineOut"] == 5.0
