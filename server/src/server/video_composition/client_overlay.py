"""客户端渲染透明叠加视频的入库流水线：安全下载 → Alpha 通道核验 → 无损重封装 → ZOS 发布。

端侧 WebCodecs/mediabunny 导出的透明 WebM 常缺少流级 `TAG:DURATION` 且容器时长短一帧；
本模块在服务端执行 `-c:v copy` 无损重封装以补齐元数据，保留原始 VP8/VP9 码流与 Alpha 通道，
上传 ZOS 后返回与 `remotion.append_track` 完全兼容的 `remotion_result` 结构。
"""

import asyncio
from fractions import Fraction
from math import isfinite
from pathlib import Path
from tempfile import TemporaryDirectory

import httpx

from . import media, public_http, zos
from .errors import CompositionError
from .settings import ZosSettings

# 限制单个客户端叠加视频下载体积，与分段媒体探测上限保持一致。
MAX_OVERLAY_BYTES = 512 * 1024 * 1024
ALLOWED_CODECS = {"vp9": "libvpx-vp9", "vp8": "libvpx"}
ALLOWED_FORMATS = {"webm", "matroska"}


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
    """核验 WebM/Matroska 容器、VP8/VP9 编码及 libvpx 解码可见的 yuva420p + alpha_mode=1。"""
    try:
        container = await media.ffprobe_json(
            str(path), timeout,
            "-show_entries", "format=format_name,duration:stream=index,codec_type,codec_name,width,height",
            remote=False,
        )
    except (OSError, TimeoutError, ValueError) as exc:
        raise CompositionError("overlay_invalid", "无法解析客户端叠加视频，请确认文件为有效 WebM", "assembling") from exc

    format_names = {item.strip().lower() for item in str(container.get("format", {}).get("format_name", "")).split(",") if item.strip()}
    if not (format_names & ALLOWED_FORMATS):
        raise CompositionError("overlay_invalid", "客户端叠加视频必须为 WebM/Matroska 容器", "assembling")

    videos = [stream for stream in container.get("streams", []) if stream.get("codec_type") == "video"]
    if not videos:
        raise CompositionError("overlay_invalid", "客户端叠加视频缺少有效视频流", "assembling")
    codec = str(videos[0].get("codec_name", "")).lower()
    decoder = ALLOWED_CODECS.get(codec)
    if decoder is None:
        raise CompositionError("overlay_invalid", "客户端叠加视频仅支持带透明通道的 VP8 或 VP9 编码", "assembling")

    # FFmpeg 原生 VP9 解码器默认隐藏 alpha 平面，需显式指定 libvpx 解码器核验 yuva420p。
    try:
        detailed = await media.ffprobe_json(
            str(path), timeout,
            "-c:v", decoder,
            "-select_streams", "v:0",
            "-show_entries", "format=duration:stream=codec_name,pix_fmt,width,height,avg_frame_rate,r_frame_rate,duration,start_time:stream_tags",
            remote=False,
        )
    except (OSError, TimeoutError, ValueError) as exc:
        raise CompositionError("overlay_invalid", "无法使用 libvpx 校验客户端叠加视频透明通道", "assembling") from exc

    detailed_streams = detailed.get("streams") or []
    if not detailed_streams:
        raise CompositionError("overlay_invalid", "客户端叠加视频缺少可解码的视频轨", "assembling")
    stream = detailed_streams[0]
    width, height = stream.get("width"), stream.get("height")
    if type(width) is not int or width <= 0 or type(height) is not int or height <= 0:
        raise CompositionError("overlay_invalid", "客户端叠加视频缺少有效分辨率", "assembling")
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
            info["duration"] = media.stream_duration(stream, "叠加视频", single_stream_duration=format_duration)
        except ValueError as exc:
            raise CompositionError("overlay_invalid", "重封装后的叠加视频缺少有效时长", "assembling") from exc
    return info


async def _remux(source: Path, target: Path, decoder: str, timeout: float) -> None:
    """执行无损 `-c:v copy` 重封装，补齐流级 `DURATION` 标签与准确容器时长，同时去除冗余音轨。"""
    process = None
    try:
        process = await asyncio.create_subprocess_exec(
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
            "-c:v", decoder, "-i", str(source),
            "-map", "0:v:0", "-an", "-c:v", "copy",
            "-y", str(target),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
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


async def prepare(task_id: str, data: dict, timeout: float, *, log=None) -> dict:
    """下载、核验、无损重封装客户端透明 WebM 并发布至 ZOS，返回标准 `remotion_result`。"""
    overlay_url = data["request"].get("overlayUrl")
    if not overlay_url:
        raise CompositionError("overlay_invalid", "缺少客户端叠加视频地址", "assembling")
    target_duration = data["duration_ms"] / 1000
    output_fps = data["output"]["fps"]
    if not isfinite(target_duration) or target_duration <= 0:
        raise CompositionError("overlay_invalid", "成片时长无效", "assembling")

    with TemporaryDirectory() as directory:
        source = Path(directory) / "source.webm"
        remuxed = Path(directory) / "overlay.webm"

        if log:
            await log("step_started", step="client_overlay_download", input={"overlay_url": overlay_url})
        downloaded_bytes = await _download(overlay_url, source, timeout)
        if log:
            await log("step_finished", step="client_overlay_download", output={"bytes": downloaded_bytes})

        if log:
            await log("step_started", step="client_overlay_remux", input={"source_bytes": downloaded_bytes})
        source_info = await _probe_alpha_stream(source, timeout, fallback_fps=output_fps, require_duration=False)
        await _remux(source, remuxed, source_info["decoder"], timeout)
        remuxed_info = await _probe_alpha_stream(remuxed, timeout, fallback_fps=output_fps, require_duration=True)
        remuxed_bytes = remuxed.stat().st_size
        duration = min(remuxed_info["duration"], target_duration)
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
            })

        object_key = f"{zos.object_prefix(data)}/{task_id}/overlay.webm"
        if log:
            await log("step_started", step="remotion_upload", input={"filename": remuxed.name, "object_key": object_key})
        upload = asyncio.create_task(asyncio.to_thread(
            zos.upload_public, [(remuxed, object_key, "video/webm")], ZosSettings(), timeout,
        ))
        try:
            urls = await asyncio.shield(upload)
        except Exception as exc:
            raise CompositionError("overlay_upload_failed", "重封装后的客户端叠加视频上传 ZOS 失败", "assembling") from exc
        finally:
            await asyncio.gather(upload, return_exceptions=True)

        if log:
            await log("step_finished", step="remotion_upload", output={
                "video_url": urls[0], "content_type": "video/webm", "bytes": remuxed_bytes,
            })

        return {
            "video_url": urls[0],
            "duration": duration,
            "width": remuxed_info["width"],
            "height": remuxed_info["height"],
            "fps": remuxed_info["fps"],
            "frames": frames,
            "source": "client_overlay",
        }
