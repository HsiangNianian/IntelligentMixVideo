"""分镜字幕预处理：按模板测量单行容量，逐镜切片提词，返回端侧可直接渲染的绝对秒时间轴。"""

import asyncio
from math import ceil
from uuid import UUID, uuid4

from fastapi import HTTPException
from openai import APIError
from pydantic import Field

from ..segmentation import segment
from ..segmentation.segmentation import _is_english, _subtitle_text, segmentation_error
from ..template.store import get_template
from . import remotion, subtitle_capacity
from .errors import CompositionError
from .schema import APIModel, StoryboardScript
from .settings import CanvasSettings


class StoryboardSubtitleRequest(StoryboardScript):
    """与配音共用分镜输入。只接收模板和文案，无需媒体与模型凭据。"""

    style_id: UUID = Field(description="已保存的模板 ID，用于确定字幕单行容量")
    title: str | None = Field(default=None, max_length=600, description="可选标题，与字幕一并提词")


class SubtitleCue(APIModel):
    """单条字幕及高亮词，起始秒包含、结束秒不包含，均从整片开头计算。"""

    shot_index: int = Field(ge=0, description="原始 shots 数组下标，包含静音镜头")
    text: str = Field(min_length=1, description="已按字幕规则清理的单行展示文字")
    start_seconds: float = Field(ge=0, description="整片起点起算，含起点")
    end_seconds: float = Field(gt=0, description="整片起点起算，不含终点")
    keywords: list[str] = Field(max_length=1, description="已校验的可见原文子串，无匹配时为空数组")


class StoryboardSubtitles(APIModel):
    """同一脚本、分镜时长和模板版本可在预览和整批导出中复用。"""

    template_revision: str = Field(description="本次读取的模板更新时间")
    duration_seconds: float = Field(gt=0, description="包含静音镜头的整片总秒数")
    max_segment_chars: int = Field(ge=1, description="本次使用的单行字幕字符上限")
    title_keywords: list[str] = Field(max_length=1, description="可选标题中的高亮词，无匹配时为空数组")
    cues: list[SubtitleCue]


async def prepare(payload: StoryboardSubtitleRequest) -> StoryboardSubtitles:
    """只读模板，独立测量并在线程中切片。不创建合成任务，不发起 ASR、TTS 或素材召回。"""
    template = await asyncio.to_thread(get_template, payload.style_id)
    try:
        snapshot = await remotion.snapshot(template)
        # 端侧按模板字效的共用画布渲染，纯 IMS 模板使用服务端输出规格。
        assets = snapshot["assets"]
        canvas = next(iter(assets.values()))["canvas"] if assets else CanvasSettings().canvas()
        limit = await subtitle_capacity.calculate(str(uuid4()), {
            "template": template.model_dump(mode="json", by_alias=True, exclude={"avatar_preview"}),
            "remotion": snapshot, "output": canvas, "request": {"compositionMode": "materials_voice"},
        })
    except CompositionError as exc:
        status = 422 if exc.error["code"] == "subtitle_capacity_too_small" else 503
        raise HTTPException(status, exc.error["message"]) from exc

    durations = [round(shot.duration_seconds * 1000) for shot in payload.shots]
    try:
        result = await asyncio.to_thread(segment, {
            "script": "\n".join(shot.text for shot in payload.shots),
            "shot_durations_ms": durations, "title": (payload.title or "").strip() or None,
            "max_segment_chars": limit, "fit_subtitles": True,
        })
    except (APIError, TimeoutError, ValueError, RuntimeError, AssertionError) as exc:
        message, status = segmentation_error(exc)
        if status == 502:
            message = "分镜切片或提词失败，请稍后重试"
        raise HTTPException(status, message) from exc

    cues = []
    for item in result["segments"]:
        language = "en" if _is_english(item["text"]) else "zh"
        text = _subtitle_text(item["text"], language)
        keyword = _subtitle_text(item["keyword"], language)
        start, end = item["start_time"], item["end_time"]
        # 端侧按 frame / fps 播放。两个切点间至少需要一个可见帧。
        if ceil(start * canvas["fps"] - 1e-6) >= ceil(end * canvas["fps"] - 1e-6):
            raise HTTPException(422, f"第 {item['shot_index'] + 1} 镜字幕不足一帧，请延长镜头或精简口播")
        cues.append(SubtitleCue(shot_index=item["shot_index"], text=text, start_seconds=start, end_seconds=end,
                                keywords=[keyword] if keyword and keyword in text else []))
    title_keyword = result.get("title_keyword")
    return StoryboardSubtitles(template_revision=snapshot["revision"], duration_seconds=sum(durations) / 1000,
                               max_segment_chars=limit, title_keywords=[title_keyword] if title_keyword else [], cues=cues)
