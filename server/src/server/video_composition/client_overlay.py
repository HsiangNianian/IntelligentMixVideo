"""客户端渲染透明叠加视频的入库流水线：安全下载 → 资源受限 Alpha 核验 → 无损重封装 → ZOS 发布。

端侧 WebCodecs/mediabunny 导出的透明 WebM 常缺少流级 `TAG:DURATION` 且容器时长短一帧；
本模块在服务端限制尺寸、时长与子进程 CPU/内存配额后执行 `-c:v copy` 无损重封装以补齐元数据，
保留原始 VP8/VP9 码流与 Alpha 通道，上传 ZOS 后返回与 `remotion.append_track` 兼容的 `remotion_result`。
"""

import asyncio
from fractions import Fraction
from functools import lru_cache
import hashlib
import json
from math import ceil, isfinite
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

from fastapi import HTTPException, UploadFile
import httpx

from . import media, public_http, zos
from .errors import CompositionError
from .settings import Settings, ZosSettings

try:
    import resource
except ImportError:  # pragma: no cover - Windows 兼容回退
    resource = None

# 限制单个客户端叠加视频体积、分辨率、时长与解码子进程资源，防止畸形 WebM 耗尽服务端资源。
MAX_OVERLAY_BYTES = 512 * 1024 * 1024
MAX_OVERLAY_WIDTH = 4096
MAX_OVERLAY_HEIGHT = 4096
MAX_OVERLAY_PIXELS = 4096 * 2160
MAX_OVERLAY_DURATION_SECONDS = 600.0
MAX_SUBPROCESS_MEMORY_BYTES = 2 * 1024 * 1024 * 1024
PROBE_SIZE_LIMIT = "10M"
ANALYZE_DURATION_LIMIT = "10M"
ALLOWED_CODECS = {"vp9": "libvpx-vp9", "vp8": "libvpx"}
ALLOWED_FORMATS = {"webm", "matroska"}


@lru_cache(maxsize=1)
def require_libvpx_decoders() -> None:
    """受理预检：核实本机具备 FFmpeg、FFprobe 及 `libvpx-vp9` / `libvpx` 解码器支持。"""
    if shutil.which("ffmpeg") is None:
        raise RuntimeError("缺少 FFmpeg，无法重封装客户端叠加视频")
    if shutil.which("ffprobe") is None:
        raise RuntimeError("缺少 FFprobe，无法探测客户端叠加视频")
    try:
        result = subprocess.run(
            ["ffmpeg", "-nostdin", "-hide_banner", "-decoders"],
            check=True, capture_output=True, text=True, timeout=10,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeError("无法检查 FFmpeg 解码器列表") from exc
    decoders = result.stdout
    missing = [name for name in ALLOWED_CODECS.values() if name not in decoders]
    if missing:
        raise RuntimeError(f"FFmpeg 缺少透明叠加所需解码器：{', '.join(missing)}")


def _subprocess_limits(timeout: float):
    """为探测与重封装子进程构造 POSIX CPU/内存限制钩子；Linux 额外限制虚拟内存上限。"""
    if resource is None:
        return None
    cpu_seconds = max(5, ceil(timeout) + 5)

    def apply() -> None:
        try:
            soft, hard = resource.getrlimit(resource.RLIMIT_CPU)
            target = cpu_seconds if hard == resource.RLIM_INFINITY else min(cpu_seconds, hard)
            resource.setrlimit(resource.RLIMIT_CPU, (target, hard if hard != resource.RLIM_INFINITY else target))
        except (OSError, ValueError):
            pass
        if sys.platform == "linux" and hasattr(resource, "RLIMIT_AS"):
            try:
                _, hard = resource.getrlimit(resource.RLIMIT_AS)
                target = MAX_SUBPROCESS_MEMORY_BYTES if hard == resource.RLIM_INFINITY else min(MAX_SUBPROCESS_MEMORY_BYTES, hard)
                resource.setrlimit(resource.RLIMIT_AS, (target, hard if hard != resource.RLIM_INFINITY else target))
            except (OSError, ValueError):
                pass

    return apply


async def _bounded_ffprobe_json(path: Path, timeout: float, *options: str) -> dict:
    """在有界探测字节数、线程数与资源限制下运行 FFprobe，超时或取消立即终止子进程。"""
    process = None
    try:
        process = await asyncio.create_subprocess_exec(
            "ffprobe", "-v", "error",
            "-protocol_whitelist", "file",
            "-probesize", PROBE_SIZE_LIMIT,
            "-analyzeduration", ANALYZE_DURATION_LIMIT,
            "-threads", "2",
            *options, "-of", "json", str(path),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            preexec_fn=_subprocess_limits(timeout),
        )
        output, stderr = await asyncio.wait_for(process.communicate(), timeout)
        if process.returncode:
            raise ValueError(f"FFprobe 退出码 {process.returncode}: {stderr.decode(errors='replace')[:4000]}")
        return json.loads(output)
    finally:
        if process is not None and process.returncode is None:
            process.kill()
            await process.wait()


def _validate_dimensions(width: object, height: object) -> tuple[int, int]:
    """校验叠加视频宽高与总像素数在安全范围内，防止畸形分辨率撑爆解码内存。"""
    if (
        type(width) is not int or type(height) is not int
        or width <= 0 or height <= 0
        or width > MAX_OVERLAY_WIDTH or height > MAX_OVERLAY_HEIGHT
        or width * height > MAX_OVERLAY_PIXELS
    ):
        raise CompositionError(
            "overlay_invalid",
            f"客户端叠加视频分辨率超出支持范围（最大 {MAX_OVERLAY_WIDTH}×{MAX_OVERLAY_HEIGHT}）",
            "assembling",
        )
    return width, height


def _validate_duration_bound(seconds: float) -> float:
    """校验叠加视频时长为有限正数且不超过服务端上限。"""
    if not isfinite(seconds) or seconds <= 0 or seconds > MAX_OVERLAY_DURATION_SECONDS:
        raise CompositionError(
            "overlay_invalid",
            f"客户端叠加视频时长无效或超过上限（最大 {int(MAX_OVERLAY_DURATION_SECONDS)} 秒）",
            "assembling",
        )
    return seconds


def _has_alpha_mode(stream: dict) -> bool:
    """检查视频流标签是否显式声明 Matroska/WebM 的 `alpha_mode=1`。"""
    tags = {str(key).upper(): str(value).strip() for key, value in (stream.get("tags") or {}).items()}
    return tags.get("ALPHA_MODE") == "1"


def _parse_fps(stream: dict, fallback: int) -> float:
    """优先读取平均帧率，缺失或无效时回退标称帧率与输出帧率。"""
    for key in ("avg_frame_rate", "r_frame_rate"):
        raw = stream.get(key)
        if not raw or raw in ("0/0", "N/A"):
            continue
        try:
            value = float(Fraction(str(raw)))
        except (ValueError, ZeroDivisionError):
            continue
        if isfinite(value) and 0 < value <= 240:
            return round(value, 6)
    return float(fallback)


async def _download(url: str, target: Path, timeout: float) -> int:
    """通过 SSRF 防护客户端流式下载公网叠加视频，核验大小与传输完整性。"""
    try:
        async with asyncio.timeout(timeout):
            async with public_http.client(timeout) as client:
                async with client.stream("GET", url, headers={"Accept-Encoding": "identity"}) as response:
                    response.raise_for_status()
                    if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                        raise CompositionError("overlay_invalid", "客户端叠加视频返回了压缩传输内容", "assembling")
                    declared = response.headers.get("Content-Length")
                    if declared is not None:
                        try:
                            declared_size = int(declared)
                        except ValueError:
                            raise CompositionError("overlay_invalid", "客户端叠加视频 Content-Length 无效", "assembling") from None
                        if declared_size <= 0 or declared_size > MAX_OVERLAY_BYTES:
                            raise CompositionError("overlay_invalid", "客户端叠加视频为空或超过大小限制", "assembling")
                    else:
                        declared_size = None
                    size = 0
                    with target.open("wb") as file:
                        async for chunk in response.aiter_bytes(256 * 1024):
                            size += len(chunk)
                            if size > MAX_OVERLAY_BYTES:
                                raise CompositionError("overlay_invalid", "客户端叠加视频超过大小限制", "assembling")
                            await asyncio.to_thread(file.write, chunk)
                    if size == 0 or (declared_size is not None and size != declared_size):
                        raise CompositionError("overlay_download_failed", "客户端叠加视频下载不完整", "assembling")
                    return size
    except CompositionError:
        raise
    except (httpx.HTTPError, httpx.InvalidURL, ValueError, OSError, TimeoutError) as exc:
        raise CompositionError("overlay_download_failed", "无法下载客户端渲染的透明叠加视频", "assembling") from exc


async def _probe_alpha_stream(path: Path, timeout: float, *, fallback_fps: int, require_duration: bool = False) -> dict:
    """先校验容器、尺寸与时长上限，再在资源受限下以 libvpx 解码核验 yuva420p + alpha_mode=1。"""
    try:
        container = await _bounded_ffprobe_json(
            path, timeout,
            "-show_entries", "format=format_name,duration:stream=index,codec_type,codec_name,width,height",
        )
    except (OSError, TimeoutError, ValueError) as exc:
        raise CompositionError("overlay_invalid", "无法解析客户端叠加视频，请确认文件为有效 WebM", "assembling") from exc

    format_names = {item.strip().lower() for item in str(container.get("format", {}).get("format_name", "")).split(",") if item.strip()}
    if not (format_names & ALLOWED_FORMATS):
        raise CompositionError("overlay_invalid", "客户端叠加视频必须为 WebM/Matroska 容器", "assembling")

    raw_container_duration = (container.get("format") or {}).get("duration")
    if raw_container_duration not in (None, "N/A"):
        try:
            _validate_duration_bound(float(raw_container_duration))
        except ValueError:
            raise CompositionError("overlay_invalid", "客户端叠加视频容器时长无效", "assembling") from None

    videos = [stream for stream in container.get("streams", []) if stream.get("codec_type") == "video"]
    if not videos:
        raise CompositionError("overlay_invalid", "客户端叠加视频缺少有效视频流", "assembling")
    codec = str(videos[0].get("codec_name", "")).lower()
    decoder = ALLOWED_CODECS.get(codec)
    if decoder is None:
        raise CompositionError("overlay_invalid", "客户端叠加视频仅支持带透明通道的 VP8 或 VP9 编码", "assembling")
    # 在启用 libvpx 解码器前先核验头部尺寸，避免畸形超高分辨率视频触发大内存分配。
    _validate_dimensions(videos[0].get("width"), videos[0].get("height"))

    # FFmpeg 原生 VP9 解码器默认隐藏 alpha 平面，需显式指定 libvpx 解码器核验 yuva420p。
    try:
        detailed = await _bounded_ffprobe_json(
            path, timeout,
            "-c:v", decoder,
            "-select_streams", "v:0",
            "-show_entries", "format=duration:stream=codec_name,pix_fmt,width,height,avg_frame_rate,r_frame_rate,duration,start_time:stream_tags",
        )
    except (OSError, TimeoutError, ValueError) as exc:
        raise CompositionError("overlay_invalid", "无法使用 libvpx 校验客户端叠加视频透明通道", "assembling") from exc

    detailed_streams = detailed.get("streams") or []
    if not detailed_streams:
        raise CompositionError("overlay_invalid", "客户端叠加视频缺少可解码的视频轨", "assembling")
    stream = detailed_streams[0]
    width, height = _validate_dimensions(stream.get("width"), stream.get("height"))
    if stream.get("pix_fmt") != "yuva420p" or not _has_alpha_mode(stream):
        raise CompositionError("overlay_invalid", "客户端叠加视频缺少有效 Alpha 透明通道（需要 yuva420p 与 alpha_mode=1）", "assembling")

    info = {
        "codec": codec,
        "decoder": decoder,
        "width": width,
        "height": height,
        "fps": _parse_fps(stream, fallback_fps),
        "pix_fmt": stream["pix_fmt"],
    }
    if require_duration:
        format_duration = (detailed.get("format") or {}).get("duration")
        try:
            probed = media.stream_duration(stream, "叠加视频", single_stream_duration=format_duration)
        except ValueError as exc:
            raise CompositionError("overlay_invalid", "重封装后的叠加视频缺少有效时长", "assembling") from exc
        info["duration"] = _validate_duration_bound(probed)
    return info


async def _remux(source: Path, target: Path, decoder: str, timeout: float) -> None:
    """在资源受限子进程内执行确定性无损 `-c:v copy` 重封装，补齐流级 `DURATION` 并保持内容哈希稳定。"""
    process = None
    try:
        process = await asyncio.create_subprocess_exec(
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
            "-threads", "2",
            "-c:v", decoder, "-i", str(source),
            "-map", "0:v:0", "-an", "-c:v", "copy",
            "-fflags", "+bitexact",
            "-max_muxing_queue_size", "1024",
            "-y", str(target),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            preexec_fn=_subprocess_limits(timeout),
        )
        _, stderr = await asyncio.wait_for(process.communicate(), timeout)
        if process.returncode or not target.is_file() or target.stat().st_size == 0:
            detail = stderr.decode(errors="replace")[:2000]
            raise ValueError(f"FFmpeg 重封装退出码 {process.returncode}: {detail}")
    except (OSError, TimeoutError, ValueError) as exc:
        raise CompositionError("overlay_remux_failed", "客户端透明叠加视频无损重封装失败", "assembling") from exc
    finally:
        if process is not None and process.returncode is None:
            process.kill()
            await process.wait()


def _file_sha256(path: Path) -> str:
    """流式计算本地文件 SHA-256 十六进制摘要，用于 ZOS 内容寻址去重。"""
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


async def ingest_file(
    source: Path,
    prefix: str,
    timeout: float,
    *,
    fallback_fps: int = 30,
    target_duration: float | None = None,
    log=None,
) -> dict:
    """校验本地透明 WebM、确定性无损重封装、按 SHA-256 判重并发布至 ZOS，供下载与直传共用。"""
    source_bytes = source.stat().st_size
    remuxed = source.with_name("overlay.webm")
    if remuxed == source:
        remuxed = source.with_name("overlay-remuxed.webm")

    if log:
        await log("step_started", step="client_overlay_remux", input={"source_bytes": source_bytes})
    source_info = await _probe_alpha_stream(source, timeout, fallback_fps=fallback_fps, require_duration=False)
    await _remux(source, remuxed, source_info["decoder"], timeout)
    remuxed_info = await _probe_alpha_stream(remuxed, timeout, fallback_fps=fallback_fps, require_duration=True)
    remuxed_bytes = remuxed.stat().st_size
    digest = await asyncio.to_thread(_file_sha256, remuxed)
    object_key = f"{prefix.rstrip('/')}/overlays/{digest[:2]}/{digest}.webm"
    duration = min(remuxed_info["duration"], target_duration) if target_duration is not None else remuxed_info["duration"]
    frames = max(1, round(duration * remuxed_info["fps"]))
    if log:
        await log("step_finished", step="client_overlay_remux", output={
            "codec": remuxed_info["codec"],
            "pix_fmt": remuxed_info["pix_fmt"],
            "width": remuxed_info["width"],
            "height": remuxed_info["height"],
            "fps": remuxed_info["fps"],
            "probed_duration": remuxed_info["duration"],
            "duration": duration,
            "frames": frames,
            "bytes": remuxed_bytes,
            "sha256": digest,
        })

    if log:
        await log("step_started", step="remotion_upload", input={"filename": remuxed.name, "object_key": object_key})
    upload = asyncio.create_task(asyncio.to_thread(
        zos.upload_public_if_absent, remuxed, object_key, "video/webm", ZosSettings(), timeout,
    ))
    try:
        video_url, reused = await asyncio.shield(upload)
    except Exception as exc:
        raise CompositionError("overlay_upload_failed", "重封装后的客户端叠加视频上传 ZOS 失败", "assembling") from exc
    finally:
        await asyncio.gather(upload, return_exceptions=True)

    if log:
        await log("step_finished", step="remotion_upload", output={
            "video_url": video_url, "content_type": "video/webm", "bytes": remuxed_bytes, "reused": reused,
        })

    return {
        "video_url": video_url,
        "duration": duration,
        "width": remuxed_info["width"],
        "height": remuxed_info["height"],
        "fps": remuxed_info["fps"],
        "frames": frames,
        "bytes": remuxed_bytes,
        "sha256": digest,
        "reused": reused,
        "source": "client_overlay",
    }


async def upload_overlay(file: UploadFile) -> dict:
    """接收客户端直传的透明 WebM，经核验与无损重封装后按 SHA-256 判重发布至 ZOS 并返回公开 overlayUrl。"""
    try:
        try:
            require_libvpx_decoders()
            ZosSettings()
            try:
                timeout = Settings().composition_http_timeout_seconds
            except Exception:
                timeout = 60.0
        except Exception:
            raise HTTPException(503, "透明叠加上传所需的 FFmpeg/libvpx 或 ZOS 存储配置不可用") from None

        with TemporaryDirectory() as directory:
            source = Path(directory) / "upload.webm"
            size = 0
            with source.open("wb") as target:
                while chunk := await file.read(256 * 1024):
                    size += len(chunk)
                    if size > MAX_OVERLAY_BYTES:
                        raise HTTPException(413, "客户端叠加视频超过上传大小限制")
                    await asyncio.to_thread(target.write, chunk)
            if size == 0:
                raise HTTPException(422, "上传的透明叠加视频不能为空")

            try:
                result = await ingest_file(source, "imv/video_composition", timeout)
            except CompositionError as exc:
                code = exc.error["code"]
                status = 503 if code == "overlay_upload_failed" else 422
                raise HTTPException(status, exc.error["message"]) from None

            return {
                "overlayUrl": result["video_url"],
                "duration": result["duration"],
                "width": result["width"],
                "height": result["height"],
                "fps": result["fps"],
                "frames": result["frames"],
                "bytes": result["bytes"],
                "sha256": result["sha256"],
                "reused": result["reused"],
            }
    finally:
        await file.close()


async def prepare(task_id: str, data: dict, timeout: float, *, log=None) -> dict:
    """下载、核验、无损重封装客户端透明 WebM 并按内容哈希去重发布至 ZOS，返回标准 `remotion_result`。"""
    overlay_url = data["request"].get("overlayUrl")
    if not overlay_url:
        raise CompositionError("overlay_invalid", "缺少客户端叠加视频地址", "assembling")
    target_duration = data["duration_ms"] / 1000
    output_fps = data["output"]["fps"]
    if not isfinite(target_duration) or target_duration <= 0:
        raise CompositionError("overlay_invalid", "成片时长无效", "assembling")

    with TemporaryDirectory() as directory:
        source = Path(directory) / "source.webm"

        if log:
            await log("step_started", step="client_overlay_download", input={"overlay_url": overlay_url})
        downloaded_bytes = await _download(overlay_url, source, timeout)
        if log:
            await log("step_finished", step="client_overlay_download", output={"bytes": downloaded_bytes})

        result = await ingest_file(
            source, zos.object_prefix(data), timeout,
            fallback_fps=output_fps, target_duration=target_duration, log=log,
        )
        result.pop("bytes", None)
        return result
