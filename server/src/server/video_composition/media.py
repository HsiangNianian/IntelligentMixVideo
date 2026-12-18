"""合成媒体时长准备：解析音视频轨时长，纯素材模式按序探测视频，够长即停，超时或取消回收子进程。

FFprobe 的启动、协议白名单、超时和回收统一由 `ffprobe_json` 完成，Remotion 叠加视频也复用它。
"""

import asyncio
from fractions import Fraction
import json
from math import isfinite
import re
from tempfile import TemporaryFile
from typing import BinaryIO

import httpx

from . import public_http
from .errors import CompositionError
from .schema import Material


# 分段媒体逐个暂存，限制单个任务同时占用的临时空间。
MAX_PROBE_BYTES = 512 * 1024 * 1024


async def public_probe_json(url: str, timeout: float, *options: str) -> dict:
    """按校验后的连接下载分段媒体，仅允许 FFprobe 读取已打开的文件。下载与探测共用超时。"""
    try:
        async with asyncio.timeout(timeout):
            with TemporaryFile() as source:
                async with public_http.client(timeout) as client:
                    async with client.stream("GET", url, headers={"Accept-Encoding": "identity"}) as response:
                        response.raise_for_status()
                        if int(response.headers.get("Content-Length", 0)) > MAX_PROBE_BYTES:
                            raise ValueError("分段媒体超过探测大小限制")
                        size = 0
                        async for chunk in response.aiter_raw(256 * 1024):
                            size += len(chunk)
                            if size > MAX_PROBE_BYTES:
                                raise ValueError("分段媒体超过探测大小限制")
                            await asyncio.to_thread(source.write, chunk)
                source.seek(0)
                return await ffprobe_json("fd:", timeout, *options, remote=False, stdin=source)
    except (httpx.HTTPError, httpx.InvalidURL) as exc:
        raise ValueError("分段媒体下载失败") from exc


async def ffprobe_json(target: str, timeout: float, *options: str, remote: bool = True,
                       stdin: BinaryIO | None = None) -> dict:
    """运行 FFprobe 并返回 JSON 输出；远程直读限定协议与读取超时，传入文件句柄时禁用网络和路径访问。

    非零退出或输出不是 JSON 抛 ValueError（含退出码和 stderr，仅供私有诊断），超过 `timeout` 抛 TimeoutError；
    超时、取消或失败时都会杀死并回收子进程。
    """
    command = ["ffprobe", "-v", "error"]
    if stdin is not None:
        command += ["-protocol_whitelist", "fd"]
    elif remote:
        command += ["-protocol_whitelist", "http,https,tcp,tls,httpproxy", "-rw_timeout", str(int(timeout * 1_000_000))]
    process = None
    try:
        process = await asyncio.create_subprocess_exec(
            *command, *options, "-of", "json", target,
            stdin=stdin, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        output, stderr = await asyncio.wait_for(process.communicate(), timeout)
        if process.returncode:
            raise ValueError(f"FFprobe 退出码 {process.returncode}: {stderr.decode(errors='replace')[:4000]}")
        return json.loads(output)
    finally:
        if process is not None and process.returncode is None:
            process.kill()
            await process.wait()


def stream_duration(stream: dict, label: str, *, single_stream_duration: str | None = None) -> float:
    """取指定流的秒数，兼容 Matroska 时长标签。仅在确认是单流文件时才由调用方传入容器时长。"""
    raw = stream.get("duration")
    if raw in (None, "N/A"):
        tags = {key.upper(): value for key, value in stream.get("tags", {}).items()}
        tag = tags.get("DURATION")
        if tag is None:
            tag = next((value for key, value in tags.items() if re.fullmatch(r"DURATION-[A-Z]{2,3}", key)), None)
        if tag is None and single_stream_duration is not None:
            raw = single_stream_duration
        else:
            parts = re.fullmatch(r"(\d+):([0-5]\d):([0-5]\d(?:\.\d+)?)", tag or "")
            if parts is None:
                raise ValueError(f"{label}流缺少有效 duration 或 DURATION 标签")
            hours, minutes, seconds = map(float, parts.groups())
            # Matroska 的 DURATION 标签包含起始偏移，扣除该轨起点才是实际时长。
            start = stream.get("start_time")
            raw = hours * 3600 + minutes * 60 + seconds - (0 if start in (None, "N/A") else float(start))
    duration = float(raw)
    if not isfinite(duration) or duration <= 0:
        raise ValueError(f"{label}流时长无效")
    return duration


async def video_duration(url: str, timeout: float, *, segmented: bool = False) -> float:
    """读取首个视频流时长。分段合成优先用原始时间基，普通合成沿用秒数与 DURATION 标签。"""
    try:
        probe = public_probe_json if segmented else ffprobe_json
        fields = "duration,start_time" + (",duration_ts,time_base" if segmented else "")
        data = await probe(
            url, timeout, "-select_streams", "v:0", "-show_entries", f"stream={fields}:stream_tags",
        )
        stream = data["streams"][0]
        if segmented and isinstance(stream.get("duration_ts"), int) and stream.get("time_base"):
            # FFprobe 的 duration 只显示六位小数，多个非整微秒镜头拼接时需要保留余数。
            stream["duration"] = stream["duration_ts"] * Fraction(stream["time_base"])
        return stream_duration(stream, "视频")
    except (OSError, TimeoutError, ValueError, ArithmeticError, KeyError, IndexError, TypeError):
        raise CompositionError("material_probe_failed", "无法读取素材视频的有效时长", "assembling") from None


async def material_durations(
    materials: list[Material], duration: float, timeout: float, *, extend_last_image: bool = False,
) -> list[float]:
    """按序准备素材时长，够长即停止；允许时仅延长末尾图片补足目标，其余时长保留供裁切。"""
    durations = []
    total = 0.0
    for material in materials:
        seconds = 3.0 if material.type == "image" else await video_duration(material.file_url, timeout)
        durations.append(seconds)
        total += seconds
        if total + 1e-8 >= duration:
            return durations
    if extend_last_image and materials and materials[-1].type == "image":
        durations[-1] += duration - total
        return durations
    raise CompositionError(
        "materials_duration_insufficient", f"素材总时长 {total:g} 秒不足目标时长 {duration:g} 秒", "assembling",
    )
