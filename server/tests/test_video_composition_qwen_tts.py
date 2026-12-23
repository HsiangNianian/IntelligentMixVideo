"""千问 TTS 分镜配音合成与 ZOS 预检去重测试；执行 uv run --project server --locked pytest server/tests/test_video_composition_qwen_tts.py -v。"""

from io import BytesIO
import math
from pathlib import Path
import shutil
import struct
from types import SimpleNamespace
import wave

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
from pydantic import SecretStr
import pytest

from server.video_composition import qwen_tts, zos
from server.video_composition.router import router


def _make_sine_wav(duration_seconds: float, sample_rate: int = 24000) -> bytes:
    """生成带有效非零波形的标准单声道 WAV，供离线模拟千问返回音频。"""
    count = int(round(duration_seconds * sample_rate))
    samples = bytearray()
    for i in range(count):
        val = int(12000 * math.sin(2 * math.pi * 440 * i / sample_rate))
        samples.extend(struct.pack("<h", val))
    buf = BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setparams((1, 2, sample_rate, 0, "NONE", ""))
        wav.writeframesraw(bytes(samples))
    return buf.getvalue()


def _test_client() -> TestClient:
    """构建仅挂载视频合成路由的轻量测试客户端。"""
    app = FastAPI()
    app.include_router(router)
    return TestClient(app)


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="需要本机 ffmpeg")
def test_qwen_tts_synthesizes_exact_duration_wav_with_silent_shot_and_precheck_dedup(monkeypatch):
    """POST /tts 合成精确时长 WAV（含空镜静音与长音频加速），二次同脚本命中 ZOS 预检零调用千问。"""
    client = _test_client()
    short_wav = _make_sine_wav(0.6)
    long_wav = _make_sine_wav(2.4)
    dashscope_calls: list[dict] = []
    stored_bucket: dict[str, bytes] = {}

    def mock_handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == qwen_tts.ENDPOINT:
            payload = request.read()
            import json
            body = json.loads(payload)
            dashscope_calls.append(body)
            tag = "short" if "第一镜" in body["input"]["text"] else "long"
            return httpx.Response(200, json={"output": {"audio": {"url": f"http://dashscope-result.oss-cn-beijing.aliyuncs.com/{tag}.wav"}}})
        if request.url.host == "dashscope-result.oss-cn-beijing.aliyuncs.com":
            assert request.url.scheme == "https"
            return httpx.Response(200, content=short_wav if request.url.path == "/short.wav" else long_wav)
        raise AssertionError(f"意外外网请求: {request.url}")

    real_httpx_client = httpx.Client
    monkeypatch.setattr(
        qwen_tts.httpx,
        "Client",
        lambda **kwargs: real_httpx_client(transport=httpx.MockTransport(mock_handler)),
    )
    monkeypatch.setattr(qwen_tts, "ASRSettings", lambda: SimpleNamespace(dashscope_api_key=SecretStr("sk-test")))
    monkeypatch.setattr(qwen_tts, "ZosSettings", lambda: SimpleNamespace(zos_web_url="https://oss.example.com"))
    monkeypatch.setattr(
        zos,
        "check_public_object",
        lambda key, size, cfg, timeout, **kwargs: f"https://oss.example.com/{key}" if key in stored_bucket and len(stored_bucket[key]) == size else None,
    )

    def fake_upload_if_absent(path: Path, key: str, content_type: str, cfg, timeout: float):
        assert content_type == "audio/wav"
        raw = path.read_bytes()
        reused = key in stored_bucket and len(stored_bucket[key]) == len(raw)
        stored_bucket[key] = raw
        return f"https://oss.example.com/{key}", reused

    monkeypatch.setattr(zos, "upload_public_if_absent", fake_upload_if_absent)

    req_body = {
        "voice": "Serena",
        "languageType": "Chinese",
        "shots": [
            {"text": "第一镜开场", "durationSeconds": 1.5},
            {"text": "", "durationSeconds": 0.5},
            {"text": "第三镜加速收尾", "durationSeconds": 1.0},
        ],
    }

    # 第 1 次调用：2 镜有效口播调 2 次千问（空镜不调千问），输出精确 3.0s 48kHz 单声道 WAV。
    resp1 = client.post("/api/v1/video-compositions/tts", json=req_body)
    assert resp1.status_code == 201
    body1 = resp1.json()
    assert len(dashscope_calls) == 2
    assert dashscope_calls[0]["input"]["voice"] == "Serena"
    assert body1["reused"] is False
    assert body1["duration"] == 3.0
    assert body1["voice"] == "Serena"
    expected_bytes = 44 + 30 * 9600
    assert body1["bytes"] == expected_bytes
    assert body1["audioUrl"] == f"https://oss.example.com/imv/video_composition/tts/{body1['sha256'][:2]}/{body1['sha256']}.wav"

    # 校验生成的 WAV 头文件与采样数严格等于 3.0 秒 @ 48 kHz 单声道。
    saved_wav = next(iter(stored_bucket.values()))
    with wave.open(BytesIO(saved_wav), "rb") as reader:
        assert reader.getnchannels() == 1
        assert reader.getsampwidth() == 2
        assert reader.getframerate() == 48000
        assert reader.getnframes() == 30 * 4800

    # 第 2 次相同请求：命中 ZOS 预检，零次调用千问，返回同一 audioUrl 且 reused=True。
    resp2 = client.post("/api/v1/video-compositions/tts", json=req_body)
    assert resp2.status_code == 201
    body2 = resp2.json()
    assert len(dashscope_calls) == 2
    assert body2["audioUrl"] == body1["audioUrl"]
    assert body2["reused"] is True


def test_qwen_tts_validation_ssrf_and_missing_credentials(monkeypatch):
    """非法脚本、非阿里云音频地址、缺少百炼密钥或权限失败分别返回 422/502/503。"""
    client = _test_client()

    # 全部为空口播、非十分之一秒、非法音色均返回 422。
    assert client.post("/api/v1/video-compositions/tts", json={"shots": [{"text": "", "durationSeconds": 1.0}]}).status_code == 422
    assert client.post("/api/v1/video-compositions/tts", json={"shots": [{"text": "正常文案", "durationSeconds": 1.25}]}).status_code == 422
    assert client.post("/api/v1/video-compositions/tts", json={"shots": [{"text": "正常文案", "durationSeconds": 1.0}], "voice": "UnknownVoice"}).status_code == 422

    # 缺少 FFmpeg -> 503。
    monkeypatch.setattr(qwen_tts.shutil, "which", lambda name: None)
    assert client.post("/api/v1/video-compositions/tts", json={"shots": [{"text": "测试", "durationSeconds": 1.0}]}).status_code == 503

    # 模拟 FFmpeg 就绪以隔离校验密钥、SSRF 阻断与上游权限失败，避免在无 FFmpeg 的 CI 环境误触 503。
    monkeypatch.setattr(qwen_tts.shutil, "which", lambda name: f"/usr/bin/{name}")

    # 缺少百炼密钥 -> 503。
    monkeypatch.setattr(qwen_tts, "ASRSettings", lambda: SimpleNamespace(dashscope_api_key=SecretStr("")))
    assert client.post("/api/v1/video-compositions/tts", json={"shots": [{"text": "测试", "durationSeconds": 1.0}]}).status_code == 503

    # 千问返回非阿里云域名 URL -> 502（阻断 SSRF）。
    monkeypatch.setattr(qwen_tts, "ASRSettings", lambda: SimpleNamespace(dashscope_api_key=SecretStr("sk-test")))
    monkeypatch.setattr(qwen_tts, "ZosSettings", lambda: SimpleNamespace(zos_web_url="https://oss.example.com"))
    monkeypatch.setattr(zos, "check_public_object", lambda *args, **kwargs: None)
    real_httpx_client = httpx.Client
    monkeypatch.setattr(
        qwen_tts.httpx,
        "Client",
        lambda **kwargs: real_httpx_client(
            transport=httpx.MockTransport(
                lambda req: httpx.Response(200, json={"output": {"audio": {"url": "http://169.254.169.254/latest.wav"}}}),
            ),
        ),
    )
    assert client.post("/api/v1/video-compositions/tts", json={"shots": [{"text": "测试", "durationSeconds": 1.0}]}).status_code == 502

    # 百炼返回 401 -> 503 提示检查权限。
    monkeypatch.setattr(
        qwen_tts.httpx,
        "Client",
        lambda **kwargs: real_httpx_client(transport=httpx.MockTransport(lambda req: httpx.Response(401))),
    )
    assert client.post("/api/v1/video-compositions/tts", json={"shots": [{"text": "测试", "durationSeconds": 1.0}]}).status_code == 503

    # 非 HTTPS 或大写方案的 ZOS_WEB_URL 必须在调用百炼付费接口前直接返回 503（与 CompositionRequest 小写 https:// 校验一致）。
    paid_called = False

    def fail_if_paid(*args, **kwargs):
        nonlocal paid_called
        paid_called = True
        raise AssertionError("不应触发付费合成")

    monkeypatch.setattr(qwen_tts, "_render_wav_bytes", fail_if_paid)
    for bad_web_url in ("http://oss.example.com", "HTTPS://oss.example.com"):
        monkeypatch.setattr(qwen_tts, "ZosSettings", lambda u=bad_web_url: SimpleNamespace(zos_web_url=u))
        http_zos_resp = client.post("/api/v1/video-compositions/tts", json={"shots": [{"text": "测试", "durationSeconds": 1.0}]})
        assert http_zos_resp.status_code == 503
        assert paid_called is False

    # 非法 durationSeconds（布尔值 true、超大有限数 1e308、超上限 601）在字段校验阶段即返回 422，不触发 500 或付费合成。
    monkeypatch.setattr(qwen_tts, "ZosSettings", lambda: SimpleNamespace(zos_web_url="https://oss.example.com"))
    for bad_duration in (True, 1e308, 600.1, "1.0"):
        bad_dur_resp = client.post(
            "/api/v1/video-compositions/tts",
            json={"shots": [{"text": "测试", "durationSeconds": bad_duration}]},
        )
        assert bad_dur_resp.status_code == 422
        assert paid_called is False

    # ZOS 预检发生超时、5xx 或匿名读取返回 408/429 限流时必须返回 503，绝不降级走付费合成。
    monkeypatch.setattr(
        zos,
        "check_public_object",
        lambda *args, **kwargs: (_ for _ in ()).throw(httpx.ReadTimeout("zos timeout")),
    )
    outage_resp = client.post("/api/v1/video-compositions/tts", json={"shots": [{"text": "测试", "durationSeconds": 1.0}]})
    assert outage_resp.status_code == 503
    assert paid_called is False


def test_zos_check_public_object_raises_on_408_and_429_in_strict_mode(monkeypatch):
    """strict 模式下，HEAD 命中但匿名 Range GET 返回 408/429 必须显式抛错，供上层返回 503 避免重复付费。"""

    class FakeStorage:
        def head_object(self, **kwargs):
            return {"ContentLength": 128}

        def close(self):
            return None

    monkeypatch.setattr(zos, "storage_client", lambda settings, timeout: FakeStorage())
    real_client = httpx.Client
    settings = SimpleNamespace(zos_web_url="https://oss.example.com", zos_bucket="bucket")

    for status in (408, 429, 503):
        monkeypatch.setattr(
            zos.httpx,
            "Client",
            lambda **kwargs: real_client(transport=httpx.MockTransport(lambda req: httpx.Response(status))),
        )
        with pytest.raises(RuntimeError, match=f"HTTP {status}"):
            zos.check_public_object("imv/video_composition/tts/aa/test.wav", 128, settings, 5.0, raise_on_read_error=True)
        # 非严格模式仍保持兼容返回 None。
        assert zos.check_public_object("imv/video_composition/tts/aa/test.wav", 128, settings, 5.0) is None


@pytest.mark.anyio
async def test_qwen_tts_concurrent_same_digest_synthesizes_once(monkeypatch):
    """同一脚本摘要并发到达时通过按摘要互斥锁串行化，仅调用一次付费合成，后者锁内命中 ZOS 复用。"""
    import asyncio

    stored: dict[str, bytes] = {}
    render_calls = 0

    monkeypatch.setattr(qwen_tts.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(qwen_tts, "ASRSettings", lambda: SimpleNamespace(dashscope_api_key=SecretStr("sk-test")))
    monkeypatch.setattr(qwen_tts, "ZosSettings", lambda: SimpleNamespace(zos_web_url="https://oss.example.com"))

    def fake_check(key: str, expected_size: int, settings, timeout: float, *, raise_on_read_error: bool = False):
        assert raise_on_read_error is True
        if key in stored and len(stored[key]) == expected_size:
            return f"https://oss.example.com/{key}"
        return None

    def fake_render(shots, api_key, voice, language_type, timeout):
        nonlocal render_calls
        render_calls += 1
        # 模拟慢速上游调用，确保第二个并发请求在锁上等待。
        import time
        time.sleep(0.05)
        total_ticks = sum(t for _, t in shots)
        return b"R" * (44 + total_ticks * 9600)

    def fake_upload(path: Path, key: str, content_type: str, settings, timeout: float):
        reused = key in stored
        stored[key] = path.read_bytes()
        return f"https://oss.example.com/{key}", reused

    monkeypatch.setattr(zos, "check_public_object", fake_check)
    monkeypatch.setattr(qwen_tts, "_render_wav_bytes", fake_render)
    monkeypatch.setattr(zos, "upload_public_if_absent", fake_upload)

    r1, r2 = await asyncio.gather(
        qwen_tts.synthesize_to_zos([("同一句口播", 10)], voice="Cherry"),
        qwen_tts.synthesize_to_zos([("同一句口播", 10)], voice="Cherry"),
    )
    assert render_calls == 1
    assert r1["audioUrl"] == r2["audioUrl"]
    assert sorted([r1["reused"], r2["reused"]]) == [False, True]
