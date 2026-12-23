"""本地镜头素材的 SHA-256 秒传检查与 ZOS 内容寻址上传。

按文件字节 SHA-256 与规范扩展名生成固定 ZOS 路径 `imv/video_composition/materials/{sha256[:2]}/{sha256}.{ext}`：
1. `check_materials()` 批量执行 ZOS `head_object` + 匿名可读校验，命中即返回公开 URL，客户端零字节上传；
2. `upload_material()` 边流式落盘边计算 SHA-256，校验体积、可选客户端摘要与基础媒体合法性后，通过
   `zos.upload_public_if_absent()` 兜底去重上传。
"""

import asyncio
import hashlib
import json
from math import isfinite
from pathlib import Path
import re
import shutil
from tempfile import TemporaryDirectory
from typing import Literal
import warnings

from fastapi import HTTPException, UploadFile
from PIL import Image, UnidentifiedImageError

from . import media, zos
from .client_overlay import PROBE_SIZE_LIMIT, ANALYZE_DURATION_LIMIT, _subprocess_limits
from .settings import Settings, ZosSettings

MAX_MATERIAL_BYTES = 200 * 1024 * 1024
MAX_MATERIAL_DURATION_SECONDS = 600.0
MAX_IMAGE_PIXELS = 40_000_000
CHECK_CONCURRENCY = 6
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")

# 扩展名白名单：映射为 (规范扩展名, 媒体类型, MIME 类型)。
MATERIAL_SPECS: dict[str, tuple[str, Literal["video", "image"], str]] = {
    "mp4": ("mp4", "video", "video/mp4"),
    "mov": ("mov", "video", "video/quicktime"),
    "webm": ("webm", "video", "video/webm"),
    "mkv": ("mkv", "video", "video/x-matroska"),
    "jpg": ("jpg", "image", "image/jpeg"),
    "jpeg": ("jpg", "image", "image/jpeg"),
    "png": ("png", "image", "image/png"),
    "webp": ("webp", "image", "image/webp"),
}

EXPECTED_IMAGE_FORMATS: dict[str, str] = {
    "jpg": "JPEG",
    "png": "PNG",
    "webp": "WEBP",
}

# FFprobe format_name 拆分为集合后，必须与声明扩展名对应的容器族存在交集，拒绝伪造扩展名（如 AVI 改名 .mp4）。
EXPECTED_VIDEO_FORMATS: dict[str, frozenset[str]] = {
    "mp4": frozenset({"mov", "mp4", "m4a", "3gp", "3g2", "mj2"}),
    "mov": frozenset({"mov", "mp4", "m4a", "3gp", "3g2", "mj2"}),
    "webm": frozenset({"webm"}),
    "mkv": frozenset({"matroska"}),
}


def resolve_material_spec(ext_or_filename: str) -> tuple[str, Literal["video", "image"], str]:
    """根据扩展名或文件名解析受支持的规范扩展名、媒体类型与 MIME 类型。"""
    cleaned = ext_or_filename.strip().lower()
    if "." in cleaned:
        cleaned = cleaned.rsplit(".", 1)[-1]
    cleaned = cleaned.lstrip(".")
    spec = MATERIAL_SPECS.get(cleaned)
    if spec is None:
        supported = ", ".join(sorted(MATERIAL_SPECS))
        raise ValueError(f"不支持的素材扩展名（仅支持 {supported}）")
    return spec


def material_object_key(sha256: str, canonical_ext: str) -> str:
    """构造基于 SHA-256 的两级分散 ZOS 对象键。"""
    digest = sha256.lower()
    return f"imv/video_composition/materials/{digest[:2]}/{digest}.{canonical_ext}"


def _resolve_timeout() -> float:
    """读取合成 HTTP 超时设置，未配置完整服务环境时回退 60 秒。"""
    try:
        return Settings().composition_http_timeout_seconds
    except Exception:
        return 60.0


def _validate_image(path: Path, canonical_ext: str) -> None:
    """核验图片未损坏、实际编码格式与规范扩展名一致且总像素不超上限，防止伪造扩展名或解压炸弹。"""
    expected_format = EXPECTED_IMAGE_FORMATS.get(canonical_ext)
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(path) as img:
                if expected_format is None or img.format != expected_format:
                    raise ValueError(f"图片实际格式 {img.format or '未知'} 与扩展名 .{canonical_ext} 不一致")
                if img.width <= 0 or img.height <= 0 or img.width * img.height > MAX_IMAGE_PIXELS:
                    raise ValueError("图片分辨率超出支持范围")
                img.verify()
            # verify 会关闭文件，且部分格式（如 JPEG）不会解码像素。通过尺寸限制后重新打开并完整解码。
            with Image.open(path) as img:
                img.load()
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError, Image.DecompressionBombWarning, ValueError, SyntaxError) as exc:
        raise HTTPException(422, f"图片素材校验失败：{exc}") from None


async def _validate_video(path: Path, canonical_ext: str, timeout: float) -> None:
    """在有界资源下用 FFprobe 核验视频容器与扩展名一致、包含有效视频流且时长为有限正数（≤ 600 秒）。"""
    if shutil.which("ffprobe") is None:
        raise HTTPException(503, "缺少 FFprobe，无法校验上传的视频素材")
    process = None
    try:
        process = await asyncio.create_subprocess_exec(
            "ffprobe", "-v", "error",
            "-protocol_whitelist", "file",
            "-probesize", PROBE_SIZE_LIMIT,
            "-analyzeduration", ANALYZE_DURATION_LIMIT,
            "-threads", "2",
            "-show_entries", "format=duration,format_name:stream=codec_type,width,height,duration,start_time:stream_tags",
            "-of", "json", str(path),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            preexec_fn=_subprocess_limits(timeout),
        )
        output, stderr = await asyncio.wait_for(process.communicate(), timeout)
        if process.returncode:
            detail = stderr.decode(errors="replace")[:500]
            raise ValueError(f"FFprobe 解析失败: {detail}")
        parsed = json.loads(output)
    except (OSError, TimeoutError, ValueError) as exc:
        raise HTTPException(422, f"视频素材无法解析，请确认文件完整有效：{exc}") from None
    finally:
        if process is not None and process.returncode is None:
            process.kill()
            await process.wait()

    fmt_info = parsed.get("format") or {}
    detected_formats = {
        part.strip().lower()
        for part in str(fmt_info.get("format_name") or "").split(",")
        if part.strip()
    }
    expected_formats = EXPECTED_VIDEO_FORMATS.get(canonical_ext, frozenset())
    if not (detected_formats & expected_formats):
        raise HTTPException(422, f"视频实际容器格式（{fmt_info.get('format_name') or '未知'}）与扩展名 .{canonical_ext} 不一致")

    videos = [s for s in parsed.get("streams", []) if s.get("codec_type") == "video"]
    if not videos:
        raise HTTPException(422, "视频素材缺少有效视频流")
    stream = videos[0]
    width, height = stream.get("width"), stream.get("height")
    if type(width) is not int or type(height) is not int or width <= 0 or height <= 0:
        raise HTTPException(422, "视频素材缺少有效宽高信息")
    single_duration = fmt_info.get("duration") if len(parsed.get("streams", [])) == 1 else None
    try:
        duration = media.stream_duration(stream, "视频素材", single_stream_duration=single_duration)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    if not isfinite(duration) or duration <= 0 or duration > MAX_MATERIAL_DURATION_SECONDS:
        raise HTTPException(422, f"视频素材时长无效或超过上限（最大 {int(MAX_MATERIAL_DURATION_SECONDS)} 秒）")


async def check_materials(items: list[dict]) -> list[dict]:
    """批量检查本地素材是否已在 ZOS 存在且可匿名读取，命中直接返回公开 URL 实现零流量秒传。"""
    try:
        storage_settings = ZosSettings()
    except Exception:
        raise HTTPException(503, "ZOS 存储配置不可用，无法执行素材秒传检查") from None
    timeout = _resolve_timeout()
    semaphore = asyncio.Semaphore(CHECK_CONCURRENCY)

    async def inspect_one(item: dict) -> dict:
        sha256 = str(item["sha256"]).lower()
        size = int(item["size"])
        canonical_ext, media_type, _ = resolve_material_spec(str(item["ext"]))
        key = material_object_key(sha256, canonical_ext)
        async with semaphore:
            try:
                url = await asyncio.to_thread(zos.check_public_object, key, size, storage_settings, timeout)
            except Exception as exc:
                raise HTTPException(503, "查询 ZOS 对象状态失败，请稍后重试") from exc
        return {
            "sha256": sha256,
            "exists": url is not None,
            "fileUrl": url,
            "type": media_type,
        }

    return list(await asyncio.gather(*(inspect_one(item) for item in items)))


async def upload_material(file: UploadFile, expected_sha256: str | None = None) -> dict:
    """接收本地镜头视频或图片上传，流式校验 SHA-256 与媒体合法性后按内容哈希去重写入 ZOS。"""
    try:
        try:
            storage_settings = ZosSettings()
        except Exception:
            raise HTTPException(503, "ZOS 存储配置不可用，无法上传镜头素材") from None
        timeout = _resolve_timeout()

        normalized_expected = expected_sha256.strip().lower() if expected_sha256 else None
        if normalized_expected is not None and not HEX64_RE.fullmatch(normalized_expected):
            raise HTTPException(422, "sha256 参数必须为 64 位小写十六进制摘要")

        filename = file.filename or ""
        try:
            canonical_ext, media_type, content_type = resolve_material_spec(filename)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None

        with TemporaryDirectory() as directory:
            source = Path(directory) / f"material.{canonical_ext}"
            hasher = hashlib.sha256()
            size = 0
            with source.open("wb") as target:
                while chunk := await file.read(256 * 1024):
                    size += len(chunk)
                    if size > MAX_MATERIAL_BYTES:
                        raise HTTPException(413, f"单个素材超过大小限制（最大 {MAX_MATERIAL_BYTES // (1024 * 1024)} MiB）")
                    hasher.update(chunk)
                    await asyncio.to_thread(target.write, chunk)
            if size == 0:
                raise HTTPException(422, "上传的素材文件不能为空")

            digest = hasher.hexdigest()
            if normalized_expected is not None and digest != normalized_expected:
                raise HTTPException(422, "文件内容 SHA-256 校验不匹配，请重新选择文件上传")

            if media_type == "image":
                await asyncio.to_thread(_validate_image, source, canonical_ext)
            else:
                await _validate_video(source, canonical_ext, timeout)

            key = material_object_key(digest, canonical_ext)
            try:
                file_url, reused = await asyncio.to_thread(
                    zos.upload_public_if_absent, source, key, content_type, storage_settings, timeout,
                )
            except Exception as exc:
                raise HTTPException(503, "镜头素材上传 ZOS 失败，请稍后重试") from exc

            return {
                "fileUrl": file_url,
                "type": media_type,
                "sha256": digest,
                "bytes": size,
                "reused": reused,
            }
    finally:
        await file.close()
