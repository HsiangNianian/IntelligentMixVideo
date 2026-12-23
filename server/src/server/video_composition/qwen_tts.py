"""千问 TTS（qwen3-tts-flash）分镜口播合成与 ZOS 内容寻址缓存。

按每镜 0.1 秒格（48 kHz 单声道每格 4800 采样 = 9600 字节）逐镜合成并精确对齐时长（超长双级 atempo
保音高加速、不足补静音、空口播镜直接补静音），拼接成单条 WAV 上传至 ZOS
`imv/video_composition/tts/{sha256[:2]}/{sha256}.wav`；因输出 WAV 字节数可精确预知，调用百炼计费接口前
先通过 `zos.check_public_object` 判重，同一脚本/时长/音色直接秒传复用并省去重复计费。
"""

import asyncio
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import wave

from fastapi import HTTPException
import httpx

from ..asr.settings import ASRSettings
from . import zos
from .settings import Settings, ZosSettings

ENDPOINT = "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation"
TTS_MODEL = "qwen3-tts-flash"
# 48 kHz 单声道 16-bit PCM：每 0.1 秒（1 tick）固定 4800 采样 = 9600 字节，与 30 fps（每 tick 3 帧）整除对齐。
SAMPLE_RATE = 48_000
SAMPLES_PER_TICK = 4_800
BYTES_PER_TICK = SAMPLES_PER_TICK * 2
WAV_HEADER_BYTES = 44
MAX_AUDIO_DOWNLOAD_BYTES = 16 * 1024 * 1024

ALLOWED_VOICES = ("Cherry", "Serena", "Ethan", "Chelsie", "Dylan", "Jada", "Sunny")
ALLOWED_LANGUAGES = ("Chinese", "English", "Auto")


def _resolve_timeout() -> float:
    """读取合成 HTTP 超时配置，未配置完整服务环境时回退 60 秒。"""
    try:
        return Settings().composition_http_timeout_seconds
    except Exception:
        return 60.0


def _run_ffmpeg(command: list[str], *, data: bytes | None = None, timeout: float = 120.0) -> bytes:
    """在精简环境变量中运行 FFmpeg 子进程，不向子进程暴露存储或百炼密钥。"""
    try:
        return subprocess.run(
            command,
            input=data,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            check=True,
            timeout=timeout,
            env={"PATH": os.environ.get("PATH", os.defpath)},
        ).stdout
    except FileNotFoundError:
        raise HTTPException(503, "媒体服务缺少 FFmpeg，无法合成配音") from None
    except (subprocess.SubprocessError, OSError):
        raise HTTPException(422, "音频解码或调速处理失败，请检查镜头时长与口播内容") from None


def fit_voice(pcm: bytes, ticks: int, *, shot_index: int = 0) -> bytes:
    """将单镜 48 kHz 单声道 PCM 调整为精确 `ticks` 个 0.1 秒格：过长用双级 atempo 保音高加速，不足补静音。"""
    target_bytes = ticks * BYTES_PER_TICK
    if len(pcm) > target_bytes:
        ratio = len(pcm) / target_bytes
        if ratio > 4.0:
            raise HTTPException(422, f"第 {shot_index + 1} 镜时长过短（口播超出 4 倍语速上限），请增加秒数或精简口播")
        factor = ratio ** 0.5
        pcm = _run_ffmpeg(
            [
                "ffmpeg", "-v", "error", "-f", "s16le", "-ar", str(SAMPLE_RATE), "-ac", "1", "-i", "-",
                "-af", f"atempo={factor:.6f},atempo={factor:.6f}",
                "-f", "s16le", "-",
            ],
            data=pcm,
        )
        if not pcm:
            raise HTTPException(422, f"第 {shot_index + 1} 镜配音加速失败，请调整镜头时长")
    return pcm[:target_bytes].ljust(target_bytes, b"\x00")


def script_digest(shots: list[tuple[str, int]], voice: str, language_type: str) -> str:
    """对模型、音色、语种与各镜 `(口播, ticks)` 计算稳定 SHA-256，用于 ZOS 预检去重与免重复计费。"""
    canonical = json.dumps(
        {
            "model": TTS_MODEL,
            "voice": voice,
            "languageType": language_type,
            "shots": [[text, ticks] for text, ticks in shots],
        },
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def tts_object_key(digest: str) -> str:
    """构造千问 TTS 配音在 ZOS 中的两级内容寻址对象键。"""
    return f"imv/video_composition/tts/{digest[:2]}/{digest}.wav"


def _synthesize_shot_pcm(
    client: httpx.Client,
    api_key: str,
    text: str,
    ticks: int,
    voice: str,
    language_type: str,
    shot_index: int,
) -> bytes:
    """调用北京地域千问 TTS 合成单镜语音并按 `ticks` 对齐；空口播镜直接返回精确静音字节。"""
    if not text:
        return b"\x00" * (ticks * BYTES_PER_TICK)
    try:
        response = client.post(
            ENDPOINT,
            headers={"Authorization": f"Bearer {api_key}"},
            json={
                "model": TTS_MODEL,
                "input": {"text": text, "voice": voice, "language_type": language_type},
            },
        )
        if response.status_code in (401, 403):
            raise HTTPException(503, "请检查百炼账号的千问语音合成权限")
        response.raise_for_status()
        audio_url_raw = response.json()["output"]["audio"]["url"]
        url = httpx.URL(audio_url_raw)
        if (
            url.scheme not in ("http", "https")
            or url.userinfo
            or url.port is not None
            or not (url.host and url.host.endswith(".aliyuncs.com"))
        ):
            raise ValueError("千问返回非阿里云域名的音频地址")
        audio = bytearray()
        with client.stream("GET", url.copy_with(scheme="https")) as download:
            download.raise_for_status()
            for block in download.iter_bytes():
                if len(audio) + len(block) > MAX_AUDIO_DOWNLOAD_BYTES:
                    raise ValueError("单镜配音超过下载体积上限")
                audio.extend(block)
    except HTTPException:
        raise
    except (httpx.HTTPError, httpx.InvalidURL, KeyError, TypeError, ValueError):
        raise HTTPException(502, f"第 {shot_index + 1} 镜千问配音失败，请稍后重试") from None

    pcm = _run_ffmpeg(
        [
            "ffmpeg", "-v", "error", "-protocol_whitelist", "pipe", "-f", "wav", "-i", "pipe:0",
            "-ar", str(SAMPLE_RATE), "-ac", "1", "-f", "s16le", "-",
        ],
        data=bytes(audio),
    )
    if not any(pcm):
        raise HTTPException(502, f"第 {shot_index + 1} 镜千问返回空音频")
    return fit_voice(pcm, ticks, shot_index=shot_index)


def _render_wav_bytes(
    shots: list[tuple[str, int]],
    api_key: str,
    voice: str,
    language_type: str,
    timeout: float,
) -> bytes:
    """顺序合成全部镜头并写入 48 kHz 单声道 16-bit 标准 RIFF WAV。"""
    output = BytesIO()
    with httpx.Client(timeout=timeout, follow_redirects=False) as client, wave.open(output, "wb") as wav:
        wav.setparams((1, 2, SAMPLE_RATE, 0, "NONE", ""))
        for idx, (text, ticks) in enumerate(shots):
            wav.writeframesraw(_synthesize_shot_pcm(client, api_key, text, ticks, voice, language_type, idx))
    return output.getvalue()


# 按脚本内容摘要串行化同文案并发请求，防止在首次合成尚未上传 ZOS 时重复触发百炼计费。
_digest_locks: dict[str, tuple[asyncio.Lock, int]] = {}


def _acquire_digest_lock(digest: str) -> asyncio.Lock:
    """获取或创建指定脚本摘要的并发互斥锁并递增引用计数。"""
    entry = _digest_locks.get(digest)
    if entry is None:
        lock = asyncio.Lock()
        _digest_locks[digest] = (lock, 1)
        return lock
    lock, refs = entry
    _digest_locks[digest] = (lock, refs + 1)
    return lock


def _release_digest_lock(digest: str, lock: asyncio.Lock) -> None:
    """递减脚本摘要互斥锁引用计数，无等待方时释放条目避免常驻内存增长。"""
    entry = _digest_locks.get(digest)
    if entry is None or entry[0] is not lock:
        return
    refs = entry[1] - 1
    if refs <= 0:
        _digest_locks.pop(digest, None)
    else:
        _digest_locks[digest] = (lock, refs)


async def synthesize_to_zos(
    shots: list[tuple[str, int]],
    voice: str = "Cherry",
    language_type: str = "Chinese",
) -> dict:
    """合成整段分镜配音并发布至 ZOS；先校验 HTTPS 配置并按脚本哈希加锁查重，故障不误走付费合成。"""
    if shutil.which("ffmpeg") is None:
        raise HTTPException(503, "媒体服务缺少 FFmpeg，无法合成配音")
    api_key = ASRSettings().dashscope_api_key.get_secret_value().strip()
    if not api_key:
        raise HTTPException(503, "服务端尚未配置百炼语音密钥（DASHSCOPE_API_KEY）")
    try:
        storage_settings = ZosSettings()
    except Exception:
        raise HTTPException(503, "ZOS 存储配置不可用，无法发布千问配音") from None

    web_url = str(getattr(storage_settings, "zos_web_url", "") or "").strip()
    if not web_url.lower().startswith("https://"):
        raise HTTPException(503, "ZOS 公开地址（ZOS_WEB_URL）必须为 HTTPS，才能供云端合成作为配音地址使用")

    timeout = _resolve_timeout()
    total_ticks = sum(ticks for _, ticks in shots)
    duration = round(total_ticks / 10, 1)
    expected_bytes = WAV_HEADER_BYTES + total_ticks * BYTES_PER_TICK
    digest = script_digest(shots, voice, language_type)
    object_key = tts_object_key(digest)

    lock = _acquire_digest_lock(digest)
    try:
        async with lock:
            # 锁内向 ZOS 预检：区分“明确不存在（返回 None）”与“存储超时/5xx/传输故障（抛错返回 503）”，避免故障期重复调用付费接口。
            try:
                existing_url = await asyncio.to_thread(
                    zos.check_public_object,
                    object_key,
                    expected_bytes,
                    storage_settings,
                    timeout,
                    raise_on_read_error=True,
                )
            except Exception as exc:
                raise HTTPException(503, "查询 ZOS 配音缓存失败，已中止合成避免重复计费，请稍后重试") from exc
            if existing_url is not None:
                return {
                    "audioUrl": existing_url,
                    "duration": duration,
                    "bytes": expected_bytes,
                    "sha256": digest,
                    "voice": voice,
                    "reused": True,
                }

            wav_bytes = await asyncio.to_thread(_render_wav_bytes, shots, api_key, voice, language_type, timeout)
            with TemporaryDirectory() as directory:
                wav_path = Path(directory) / "narration.wav"
                await asyncio.to_thread(wav_path.write_bytes, wav_bytes)
                try:
                    audio_url, reused = await asyncio.to_thread(
                        zos.upload_public_if_absent, wav_path, object_key, "audio/wav", storage_settings, timeout,
                    )
                except Exception as exc:
                    raise HTTPException(503, "千问配音上传 ZOS 失败，请稍后重试") from exc

            return {
                "audioUrl": audio_url,
                "duration": duration,
                "bytes": len(wav_bytes),
                "sha256": digest,
                "voice": voice,
                "reused": reused,
            }
    finally:
        _release_digest_lock(digest, lock)
