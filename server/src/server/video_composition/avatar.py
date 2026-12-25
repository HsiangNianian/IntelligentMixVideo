"""圆形蒙版与同屏头像共用固定人脸定位；FFmpeg 可取消，检测结果随合成任务保存。"""

import asyncio
from math import floor
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image

from ..template.avatar import AvatarEffects
from ..template.split_screen import SplitScreen
from .errors import CompositionError
from .playback import material_intervals, visible_split_intervals
from .settings import ZosSettings
from .zos import object_prefix, upload_public

MODEL = Path(__file__).with_name("models") / "face_detection_yunet_2023mar.onnx"
# 头像和蒙版允许的最短配置时长。与素材、片尾取交集后可能只剩几毫秒。
MIN_SAMPLE_SECONDS = 0.1


def locate(content: bytes, config: AvatarEffects) -> dict | None:
    """同一短片最多八帧，单人脸位置合并后留出头发和轻微移动空间；无脸返回 None。"""
    import cv2
    import numpy as np

    detector = cv2.FaceDetectorYN.create(str(MODEL), "", (320, 320), 0.8)
    boxes = []
    for jpeg in content.split(b"\xff\xd9")[:-1]:
        frame = cv2.imdecode(np.frombuffer(jpeg + b"\xff\xd9", dtype=np.uint8), cv2.IMREAD_COLOR)
        if frame is None:
            raise ValueError("人脸检测帧无法解码")
        height, width = frame.shape[:2]
        detector.setInputSize((width, height))
        _, faces = detector.detect(frame)
        if faces is not None:
            # 业务输入为单人；同一人偶发重复检测时取最高置信度框。
            boxes.append(max(faces, key=lambda face: face[-1])[:4])
    if not content or not content.endswith(b"\xff\xd9"):
        raise ValueError("人脸检测没有完整视频帧")
    if not boxes:
        return None
    boxes = np.asarray(boxes)
    left, top = boxes[:, :2].min(axis=0)
    right, bottom = (boxes[:, :2] + boxes[:, 2:4]).max(axis=0)
    face_height = float(np.median(boxes[:, 3]))
    radius = min(float(max(right - left, bottom - top) * config.circle_scale / 2), width / 2, height / 2)
    return {"x": float(np.clip((left + right) / 2, radius, width - radius) / width),
            "y": float(np.clip((top + bottom) / 2 - face_height * 0.12, radius, height - radius) / height),
            "radius": radius / width,
            "aspect": width / height}


def circle_intervals(data: dict) -> list[tuple[float, float]]:
    """头像仅在指定时段命中素材时才需要人脸定位。"""
    layout = data["template"].get("split_screen") or {}
    if not layout.get("enabled") or layout.get("layout") != "circle":
        return []
    duration = data["duration_ms"] / 1000
    materials = material_intervals(data.get("matches", []), duration)
    return visible_split_intervals(materials.values(), data.get("avatar_opening"), layout=SplitScreen.model_validate(layout),
                                   duration=duration, fps=data["output"]["fps"])


async def prepare(task_id: str, data: dict, timeout: float) -> dict | None:
    """优先采样黑底蒙版；单独设置头像时优先选首段足够长的同屏画面，旧布局沿用片头定位。"""
    config = AvatarEffects.model_validate(data["template"].get("avatar_effects") or {})
    fps = data["output"]["fps"]
    duration = data["duration_ms"] / 1000
    first = floor(min(config.opening_start, duration) * fps + 0.5)
    show_mask = config.opening_enabled and config.opening_start < duration and first / fps < duration
    sample_frames = max(1, floor(config.opening_duration * fps + 0.5))
    if show_mask:
        start = first / fps
        seconds = min(duration, (first + sample_frames) / fps) - start
    else:
        spans = circle_intervals(data)
        layout = data["template"].get("split_screen") or {}
        if not spans and (config.opening_enabled or layout.get("layout") == "circle"):
            return None
        if spans and SplitScreen.model_validate(layout).circle_avatar:
            start, end = next((span for span in spans if span[1] - span[0] >= MIN_SAMPLE_SECONDS), spans[0])
            seconds = min(end - start, 2)
        else:
            start, seconds = 0, min(duration, sample_frames / fps)
    # 保留起点前的解码帧。fps 从相对时间零开始，向上取整使每个采样点取覆盖它的源帧，片尾也可用。
    rate, frames = (fps, 1) if seconds < MIN_SAMPLE_SECONDS else (8 / seconds, 8)
    command = ["ffmpeg", "-v", "error", "-protocol_whitelist", "http,https,tcp,tls,httpproxy",
               "-rw_timeout", str(int(timeout * 1_000_000)), "-ss", str(start), "-noaccurate_seek", "-i", data["request"]["videoUrl"],
               "-t", str(seconds), "-an", "-vf",
               f"fps={rate}:start_time=0:round=up,scale=iw*sar:ih,setsar=1,scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2",
               "-frames:v", str(frames), "-threads", "1", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"]
    process = None
    try:
        process = await asyncio.create_subprocess_exec(*command, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        content, stderr = await asyncio.wait_for(process.communicate(), timeout)
        if process.returncode:
            raise ValueError(f"人脸检测抽帧失败: {stderr.decode(errors='replace')[:2000]}")
        circle = await asyncio.to_thread(locate, content, config)
        if circle is None:
            return None
        if not show_mask:
            return {**circle, "duration": 0}

        def background() -> str:
            """独立全画布黑底覆盖业务视频，圆形视频位于它上方，文字仍在最上层。"""
            with TemporaryDirectory() as directory:
                path = Path(directory) / "black.png"
                Image.new("RGB", (2, 2), "black").save(path)
                return upload_public([(path, f"{object_prefix(data)}/{task_id}/opening.png", "image/png")], ZosSettings(), timeout)[0]

        return {**circle, "start": start, "duration": seconds, "background": await asyncio.to_thread(background)}
    except Exception as exc:
        raise CompositionError("avatar_opening_failed", "数字人脸部检测失败，请检查视频、检测模型和服务环境", "assembling") from exc
    finally:
        if process is not None and process.returncode is None:
            process.kill()
            await process.wait()
