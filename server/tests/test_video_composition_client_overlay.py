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

    def fake_upload_if_absent(path, key, content_type, settings, timeout):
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
        return f"https://oss.example.com/{key}", False

    monkeypatch.setattr(public_http, "client", _mock_public_client(raw_bytes))
    monkeypatch.setattr(zos, "upload_public_if_absent", fake_upload_if_absent)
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

    digest = result["sha256"]
    assert len(digest) == 64
    assert result["video_url"] == f"https://oss.example.com/imv/video_composition/overlays/{digest[:2]}/{digest}.webm"
    assert result["source"] == "client_overlay"
    assert result["reused"] is False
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
@pytest.mark.parametrize("shots", [None, [1.5, 2, 1.5]])
async def test_assemble_overlay_background_with_optional_storyboard(
    composition_case, composition_runtime, monkeypatch, shots,
):
    """从请求快照恢复后按分镜切点保留全部画面，未指定时长的单图仍可延长至成片结束。"""
    store.initialize_schema()
    request = {
        "styleId": composition_case["request"]["styleId"],
        "overlayUrl": "https://cdn.example.com/mobile/overlay.webm",
        "materials": [{"fileUrl": "https://cdn.example.com/bg.jpg", "type": "image"}],
        "processRules": {"videoDuration": 5},
    }
    if shots:
        request["materials"] = [{"fileUrl": f"https://cdn.example.com/{i}.jpg", "type": "image"} for i in range(3)]
        request["processRules"]["shotDurations"] = shots
    snapshot = CompositionRequest.model_validate(request).model_dump(mode="json", by_alias=True)
    record = store.create(snapshot, composition_runtime.settings.output())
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
        """隔离 IMS 存储地址查询。"""
        return "outin-bucket.oss-cn-shanghai.aliyuncs.com"

    monkeypatch.setattr(ims.IMS, "storage_location", fake_storage)
    await service.Job(composition_runtime, record, composition_runtime.settings).assemble()
    saved = store.get(record["task_id"])
    assert saved["stage"] == "submitting"
    assert saved["data"]["material_durations"] == (shots or [5.0])
    clips = saved["data"]["timeline"]["VideoTracks"][0]["VideoTrackClips"]
    assert [clip["MediaURL"] for clip in clips] == [item["fileUrl"] for item in request["materials"]]
    assert [(clip["TimelineIn"], clip["TimelineOut"]) for clip in clips] == (
        [(0, 1.5), (1.5, 3.5), (3.5, 5)] if shots else [(0, 5)]
    )
    assert all(clip["Type"] == "Image" for clip in clips)


@pytest.mark.parametrize("shots", [[], [5], [2, 3, 1], [2, 2], [0, 5], [1.25, 3.75], ["2", 3], [True, 4], [600, 1]])
def test_invalid_shot_durations_are_rejected(client, composition_case, shots):
    """镜数、总长、步长和类型必须匹配，在预检和入队之前返回 422。"""
    request = {
        "styleId": composition_case["request"]["styleId"],
        "overlayUrl": "https://cdn.example.com/mobile/overlay.webm",
        "materials": [{"fileUrl": f"https://cdn.example.com/{i}.jpg", "type": "image"} for i in range(2)],
        "processRules": {"videoDuration": 5, "shotDurations": shots},
    }
    response = client.post("/api/v1/video-compositions", json=request)
    assert response.status_code == 422
    assert response.json() == {"code": 422, "message": "请求参数无效", "data": None}
    assert not store.pending([], 10)


@pytest.mark.anyio
async def test_voice_storyboard_probes_each_video_and_only_adjusts_tail(monkeypatch):
    """长视频仅用指定部分，配音尾差只调整末镜，超出容差或后续视频过短时拒绝组装。"""
    request = CompositionRequest.model_validate({
        "styleId": str(uuid4()), "audioUrl": "https://cdn.example.com/voice.wav", "copy": "配音",
        "overlayUrl": "https://cdn.example.com/overlay.webm",
        "materials": [{"fileUrl": f"https://cdn.example.com/{i}.mp4", "type": "video"} for i in range(2)],
        "processRules": {"shotDurations": [1.5, 2]},
    })
    lengths = [12, 2.05]

    async def probe(url, timeout):
        """首镜已长于成片，末镜仍须单独探测。"""
        return lengths[0] if url.endswith("0.mp4") else lengths[1]

    monkeypatch.setattr(media, "video_duration", probe)
    shots = request.process_rules.shot_durations
    for duration, tail in [(3.45, 1.95), (3.55, 2.05)]:
        assert await media.material_durations(request.materials, duration, 10, shot_durations=shots) == [1.5, tail]
    assert shots == [1.5, 2]
    with pytest.raises(CompositionError) as exc:
        await media.material_durations(request.materials, 3.551, 10, shot_durations=shots)
    assert exc.value.error["code"] == "storyboard_duration_mismatch"
    lengths[1] = 1.99
    with pytest.raises(CompositionError) as exc:
        await media.material_durations(request.materials, 3.5, 10, shot_durations=shots)
    assert exc.value.error["code"] == "materials_duration_insufficient"


@pytest.mark.skipif(shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None, reason="需要本机 ffmpeg/ffprobe")
def test_upload_overlay_endpoint_valid_opaque_oversize_and_unavailable(tmp_path, monkeypatch):
    """POST /api/v1/video-compositions/overlays 校验透明 WebM 并返回 ZOS 地址，异常分别返回 422/413/503。"""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from server.video_composition.router import router

    app = FastAPI()
    app.include_router(router)
    client = TestClient(app)

    alpha_file = tmp_path / "alpha.webm"
    _make_sample_video(alpha_file, codec="libvpx-vp9", pix_fmt="yuva420p", duration=1.5, extra=["-auto-alt-ref", "0", "-b:v", "200k"])
    opaque_file = tmp_path / "opaque.webm"
    _make_sample_video(opaque_file, codec="libvpx-vp9", pix_fmt="yuv420p", duration=0.5, extra=["-b:v", "100k"])

    stored_keys: set[str] = set()

    def fake_upload_if_absent(path, key, content_type, settings, timeout):
        reused = key in stored_keys
        stored_keys.add(key)
        return f"https://oss.example.com/{key}", reused

    monkeypatch.setattr(client_overlay, "require_libvpx_decoders", lambda: None)
    monkeypatch.setattr(client_overlay, "ZosSettings", lambda: object())
    monkeypatch.setattr(zos, "upload_public_if_absent", fake_upload_if_absent)

    # 1. 合法 VP9+Alpha WebM 首次上传 -> 201、reused=False，按 SHA-256 写入固定路径；重复上传同一文件命中去重 -> reused=True 且 URL 完全一致。
    raw_alpha = alpha_file.read_bytes()
    resp = client.post("/api/v1/video-compositions/overlays", files={"file": ("overlay.webm", raw_alpha, "video/webm")})
    assert resp.status_code == 201
    body = resp.json()
    digest = body["sha256"]
    assert len(digest) == 64
    assert body["overlayUrl"] == f"https://oss.example.com/imv/video_composition/overlays/{digest[:2]}/{digest}.webm"
    assert body["reused"] is False
    assert body["width"] == 64 and body["height"] == 64
    assert body["duration"] == pytest.approx(1.5, abs=0.1)
    assert body["bytes"] > 0

    second = client.post("/api/v1/video-compositions/overlays", files={"file": ("overlay-dup.webm", raw_alpha, "video/webm")})
    assert second.status_code == 201
    second_body = second.json()
    assert second_body["sha256"] == digest
    assert second_body["overlayUrl"] == body["overlayUrl"]
    assert second_body["reused"] is True
    assert len(stored_keys) == 1

    # 2. 不透明 WebM -> 422；空文件 -> 422。
    bad = client.post("/api/v1/video-compositions/overlays", files={"file": ("opaque.webm", opaque_file.read_bytes(), "video/webm")})
    assert bad.status_code == 422
    empty = client.post("/api/v1/video-compositions/overlays", files={"file": ("empty.webm", b"", "video/webm")})
    assert empty.status_code == 422

    # 3. 超过大小限制 -> 413（校验 Content-Length 与无 Content-Length 流式传输均在落盘解析前提前拒绝）。
    from server.video_composition import router as router_mod

    monkeypatch.setattr(client_overlay, "MAX_OVERLAY_BYTES", 64)
    monkeypatch.setattr(router_mod, "MAX_MULTIPART_OVERHEAD_BYTES", 64)
    huge = client.post("/api/v1/video-compositions/overlays", files={"file": ("huge.webm", b"x" * 200, "video/webm")})
    assert huge.status_code == 413

    called_handler = False
    orig_upload = client_overlay.upload_overlay

    async def spy_upload(file):
        nonlocal called_handler
        called_handler = True
        return await orig_upload(file)

    monkeypatch.setattr(client_overlay, "upload_overlay", spy_upload)

    def streamed_multipart():
        yield b"--bound\r\nContent-Disposition: form-data; name=\"file\"; filename=\"stream.webm\"\r\nContent-Type: video/webm\r\n\r\n"
        yield b"x" * 200
        yield b"\r\n--bound--\r\n"

    streamed = client.post(
        "/api/v1/video-compositions/overlays",
        content=streamed_multipart(),
        headers={"Content-Type": "multipart/form-data; boundary=bound"},
    )
    assert streamed.status_code == 413
    assert called_handler is False
    monkeypatch.setattr(client_overlay, "upload_overlay", orig_upload)
    monkeypatch.setattr(client_overlay, "MAX_OVERLAY_BYTES", 512 * 1024 * 1024)
    monkeypatch.setattr(router_mod, "MAX_MULTIPART_OVERHEAD_BYTES", 2 * 1024 * 1024)

    # 4. 缺少 libvpx/ZOS 环境 -> 503。
    monkeypatch.setattr(client_overlay, "require_libvpx_decoders", lambda: (_ for _ in ()).throw(RuntimeError("missing libvpx")))
    unavail = client.post("/api/v1/video-compositions/overlays", files={"file": ("a.webm", b"x", "video/webm")})
    assert unavail.status_code == 503


def test_timed_overlay_jobs_use_ovlt_status_prefix_isolated_from_legacy_ovl_workers(composition_case):
    """带 processRules.shotDurations 的叠加任务使用 ovlt_ 状态前缀与仅认领 ovl_ 的旧工作进程隔离，同时保持对外公共状态。"""
    from sqlalchemy import select
    from server.database import get_engine
    from server.video_composition import store

    store.initialize_schema()
    plain = store.create(
        {"overlayUrl": "https://cdn.example.com/a.webm", "styleId": "00000000-0000-0000-0000-000000000001"},
        {"width": 1080, "height": 1920},
    )
    timed = store.create(
        {
            "overlayUrl": "https://cdn.example.com/b.webm",
            "styleId": "00000000-0000-0000-0000-000000000001",
            "processRules": {"shotDurations": [1.5, 2.0]},
        },
        {"width": 1080, "height": 1920},
    )
    assert plain["status"] == "queued"
    assert timed["status"] == "queued"

    with get_engine().connect() as conn:
        plain_raw = conn.execute(select(store.tasks.c.status).where(store.tasks.c.task_id == plain["task_id"])).scalar_one()
        timed_raw = conn.execute(select(store.tasks.c.status).where(store.tasks.c.task_id == timed["task_id"])).scalar_one()
    assert plain_raw == "ovl_queued"
    assert timed_raw == "ovlt_queued"

    advanced = store.advance(timed, "assembling", status="processing")
    assert advanced is not None and advanced["status"] == "processing"
    with get_engine().connect() as conn:
        timed_proc = conn.execute(select(store.tasks.c.status).where(store.tasks.c.task_id == timed["task_id"])).scalar_one()
    assert timed_proc == "ovlt_processing"
    assert store.get(timed["task_id"])["status"] == "processing"


def test_zos_upload_public_if_absent_head_object_dedup_and_repair(tmp_path, monkeypatch):
    """zos.upload_public_if_absent 在 404 时上传、大小与匿名可读一致时跳过上传、大小不匹配时自动补传。"""
    from types import SimpleNamespace
    from botocore.exceptions import ClientError

    sample = tmp_path / "overlay.webm"
    sample.write_bytes(b"12345678")
    settings = SimpleNamespace(zos_web_url="https://oss.example.com", zos_bucket="bucket-a")
    upload_calls = []

    def fake_upload_public(files, cfg, timeout, *, log=None):
        upload_calls.append(files[0][1])
        return [f"{cfg.zos_web_url}/{files[0][1]}"]

    class FakeStorage:
        def __init__(self, behavior):
            self.behavior = behavior

        def head_object(self, Bucket, Key):
            return self.behavior(Bucket, Key)

        def close(self):
            pass

    monkeypatch.setattr(zos, "upload_public", fake_upload_public)

    # 场景 A：head_object 报 404 或无 ListBucket 权限时的 403 -> 均视为未命中并执行上传。
    def not_found(bucket, key):
        raise ClientError({"Error": {"Code": "404"}, "ResponseMetadata": {"HTTPStatusCode": 404}}, "HeadObject")

    def forbidden_missing(bucket, key):
        raise ClientError({"Error": {"Code": "403"}, "ResponseMetadata": {"HTTPStatusCode": 403}}, "HeadObject")

    monkeypatch.setattr(zos, "storage_client", lambda cfg, timeout: FakeStorage(not_found))
    url, reused = zos.upload_public_if_absent(sample, "imv/video_composition/overlays/aa/hash.webm", "video/webm", settings, 10)
    assert url == "https://oss.example.com/imv/video_composition/overlays/aa/hash.webm"
    assert reused is False
    assert len(upload_calls) == 1

    monkeypatch.setattr(zos, "storage_client", lambda cfg, timeout: FakeStorage(forbidden_missing))
    url_403, reused_403 = zos.upload_public_if_absent(sample, "imv/video_composition/overlays/aa/hash.webm", "video/webm", settings, 10)
    assert url_403 == url and reused_403 is False
    assert len(upload_calls) == 2

    # 场景 B：head_object 命中且 ContentLength 匹配 + 匿名 Range 读取返回 206 -> 跳过上传。
    real_client = httpx.Client
    monkeypatch.setattr(zos, "storage_client", lambda cfg, timeout: FakeStorage(lambda b, k: {"ContentLength": 8}))
    monkeypatch.setattr(
        zos.httpx,
        "Client",
        lambda **kwargs: real_client(
            transport=httpx.MockTransport(lambda req: httpx.Response(206, content=b"1")),
        ),
    )
    url2, reused2 = zos.upload_public_if_absent(sample, "imv/video_composition/overlays/aa/hash.webm", "video/webm", settings, 10)
    assert url2 == url
    assert reused2 is True
    assert len(upload_calls) == 2

    # 场景 C：head_object 大小不匹配 -> 自动重新上传覆盖修复。
    monkeypatch.setattr(zos, "storage_client", lambda cfg, timeout: FakeStorage(lambda b, k: {"ContentLength": 3}))
    url3, reused3 = zos.upload_public_if_absent(sample, "imv/video_composition/overlays/aa/hash.webm", "video/webm", settings, 10)
    assert url3 == url
    assert reused3 is False
    assert len(upload_calls) == 3
