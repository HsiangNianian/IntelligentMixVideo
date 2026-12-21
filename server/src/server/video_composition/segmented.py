"""ME / TC 分段混剪：接收上游已选好的媒体，按各段配音定长，生成共用合成时间线的输入。"""

from math import floor
from typing import Annotated, Literal, Self
from uuid import UUID

from fastapi import HTTPException
from pydantic import Field, field_validator, model_validator
from pydantic_settings import SettingsError

from ..segmentation.segmentation import _core
from ..template.schema import Template
from . import media
from .errors import CompositionError
from .public_http import PublicURL
from .schema import APIModel, CompositionRequest
from .settings import SegmentedSettings


# 收尾定格可以避免闪切。限制单个任务额外展开的镜头数，防止极短视频放大成无界的时间线。
MAX_FREEZE_GAP_US = 200_000
MAX_LOOP_CLIPS = 500


class GroupMaterial(APIModel):
    """组内按序取用的素材。视频使用实际流时长，图片可显式指定秒数。"""

    material_url: PublicURL
    type: Literal["video", "image"] = "video"
    duration: float = Field(default=0, ge=0, strict=True, allow_inf_nan=False)


class Subdivision(APIModel):
    """上游提供一段口播和对应画面，标注秒数只作参考。"""

    subdivision_audio_url: PublicURL
    subdivision_copy: str = Field(min_length=1, max_length=20000)
    duration: float | None = Field(default=None, ge=0, strict=True, allow_inf_nan=False)
    materials: list[GroupMaterial] = Field(min_length=1, max_length=50)

    @field_validator("subdivision_copy")
    @classmethod
    def require_caption(cls, value: str) -> str:
        """沿用切片的正文计数规则，保留原标点供字幕显示和旧版 copy 匹配。"""
        if not _core(value):
            raise ValueError("中段文案必须包含正文")
        return value


class SegmentedRequest(APIModel):
    """分段入口独有的头尾、分组和包装字段。兼容旧包中的顶层 audioUrl，配音只取各段。"""

    request_id: UUID | None = None
    style_id: UUID | Annotated[str, Field(pattern=r"^[0-9a-fA-F]{24}$")]
    material_edit_type: Literal[3, 4] = 3
    open_video: PublicURL
    open_audio: PublicURL
    end_video: PublicURL
    end_audio: PublicURL
    subdivisions: list[Subdivision] = Field(min_length=1, max_length=100)
    opening_copy: str | None = None
    ending_copy: str | None = None
    copy_text: str | None = Field(default=None, alias="copy", max_length=20000)
    title: str | None = None
    key_words: list[str] = Field(default_factory=list)
    background_music: PublicURL | None = None
    callback_url: PublicURL | None = None

    @model_validator(mode="after")
    def resolve_captions(self) -> Self:
        """旧包用完整文案中唯一的连续中段定位头尾；无法定位时要求调用方明确提供。"""
        # 备用视频也可能逐一探测，限制整个任务的最坏探测次数。
        if sum(len(group.materials) for group in self.subdivisions) > 500:
            raise ValueError("中段素材总数超过 500")
        middle = "".join(group.subdivision_copy for group in self.subdivisions)
        if self.copy_text and (self.opening_copy is None or self.ending_copy is None):
            # count 只统计不重叠的匹配，重复短语也可能有两个不同的起点。
            start = self.copy_text.find(middle)
            if start < 0 or start != self.copy_text.rfind(middle):
                raise ValueError("无法从 copy 确定头尾文案，请提供 openingCopy 和 endingCopy")
            if self.opening_copy is None:
                self.opening_copy = self.copy_text[:start]
            if self.ending_copy is None:
                self.ending_copy = self.copy_text[start + len(middle):]
        if len(self.script()) > 20000:
            raise ValueError("合并文案超过 20000 字符")
        return self

    def script(self) -> str:
        """每条音频占一行，空头尾保留时长但不显示文字，组内换行不另起音频段。"""
        lines = [self.opening_copy or "", *(s.subdivision_copy for s in self.subdivisions), self.ending_copy or ""]
        return "\n".join(" ".join(line.splitlines()).strip() for line in lines)

    def snapshot(self) -> tuple[CompositionRequest, dict]:
        """受理前固定模板 ID 和素材顺序，恢复时不依赖原始 JSON 或新的映射配置。"""
        style = self.style_id
        if not isinstance(style, UUID):
            try:
                style = SegmentedSettings().imv_segmented_style_map.get(style)
            except (SettingsError, ValueError):
                raise HTTPException(503, "分段混剪模板映射配置无效") from None
            if style is None:
                raise HTTPException(422, "未配置该 styleId 对应的 IMV 模板 UUID")
        music = {"audioSwitch": True, "audioUrl": self.background_music} if self.background_music else None
        request = CompositionRequest.from_snapshot({
            "compositionMode": "segmented", "styleId": style, "text": self.script(), "title": self.title,
            "packRules": {"backgroundMusic": music}, "callbackUrl": self.callback_url,
        })
        groups = [{"audio": self.open_audio, "materials": [GroupMaterial(material_url=self.open_video).model_dump()]}]
        groups.extend({"audio": group.subdivision_audio_url, "materials": [item.model_dump() for item in group.materials]}
                      for group in self.subdivisions)
        groups.append({"audio": self.end_audio, "materials": [GroupMaterial(material_url=self.end_video).model_dump()]})
        return request, {"segmented": {"groups": groups, "material_edit_type": self.material_edit_type,
                                       "key_words": self.key_words}}


def static_template(template: Template) -> Template:
    """ME 只保留静态标题、字幕样式和画框。在提取 Remotion 资产前裁掉动效，不改云端模板。"""
    tracks = []
    for track in template.tracks:
        if track.target in ("title", "subtitle"):
            editor = track.editor.model_copy(update={f"{track.target}_{motion}": "" for motion in ("in", "out", "loop")})
            tracks.append(track.model_copy(update={"editor": editor}))
    selected = {key for track in tracks for key in track.editor.selected_effects().values()}
    return template.model_copy(update={
        "tracks": tracks, "transition_enabled": False,
        "effects": [item for item in template.effects if item.id in selected],
        "effect_ids": [key for key in template.effect_ids if key in selected],
    })


async def audio_duration_ms(url: str, timeout: float) -> int:
    """按首条音轨确定配音毫秒数，不能让较长的其他轨道推迟下一段。"""
    try:
        result = await media.public_probe_json(
            url, timeout, "-select_streams", "a:0", "-show_entries",
            "stream=duration,start_time:stream_tags:format=nb_streams,duration",
        )
        container = result.get("format", {})
        fallback = container.get("duration") if container.get("nb_streams") == 1 else None
        duration = media.stream_duration(result["streams"][0], "音频", single_stream_duration=fallback)
        milliseconds = floor(duration * 1000 + 1e-7)
        if milliseconds <= 0:
            raise ValueError("配音不足一毫秒")
        return milliseconds
    except (OSError, TimeoutError, ValueError, OverflowError, IndexError, KeyError, TypeError) as exc:
        raise CompositionError("audio_probe_failed", "无法读取分段配音的实际时长", "assembling") from exc


async def plan_groups(groups: list[dict], timeout: float, fps: int) -> dict:
    """配音固定每组毫秒边界，镜头累计到微秒。补时只动本组末条，源出点与成片时长分开保存。"""
    materials, durations_us, narration, fills = [], [], [], []
    video_seconds = {}
    loop_budget = MAX_LOOP_CLIPS
    for index, group in enumerate(groups):
        target_ms = await audio_duration_ms(group["audio"], timeout)
        target_us = target_ms * 1000
        elapsed = 0.0
        cursor_us = 0
        for item in group["materials"]:
            url = item["material_url"]
            if item["type"] == "image":
                seconds = item["duration"] or 3
            else:
                if url not in video_seconds:
                    video_seconds[url] = await media.video_duration(url, timeout, segmented=True)
                seconds = video_seconds[url]
            if seconds < 0.001:
                raise CompositionError("material_probe_failed", "分段画面不足一毫秒", "assembling")
            elapsed += seconds
            end_us = round(min(elapsed, target_ms / 1000) * 1_000_000)
            materials.append({"fileUrl": url, "type": item["type"]})
            durations_us.append(end_us - cursor_us)
            cursor_us = end_us
            # 先判断缺口，再决定是否探测下一条，避免只用几帧备用画面。
            if target_us - cursor_us <= MAX_FREEZE_GAP_US:
                break

        gap_us = target_us - cursor_us
        avatar = index in (0, len(groups) - 1)
        # 按首次缺口定策略。头尾口型保持原速，循环后的余量也不再改成慢放。
        slow = not avatar and MAX_FREEZE_GAP_US < gap_us <= 1_000_000
        # 只重复本组最后的视频，保留累计舍入精度。不足一帧的源无法有效循环。
        if not avatar and gap_us > 1_000_000 and item["type"] == "video" and seconds * fps >= 1:
            while gap_us > MAX_FREEZE_GAP_US and loop_budget:
                elapsed += seconds
                end_us = round(min(elapsed, target_ms / 1000) * 1_000_000)
                fills.append({"index": len(materials), "mode": "loop"})
                materials.append(materials[-1])
                durations_us.append(end_us - cursor_us)
                cursor_us = end_us
                gap_us = target_us - cursor_us
                loop_budget -= 1

        if gap_us:
            # 用整数微秒判断 IMS 的 0.1 倍速下限，避免浮点误差把恰好十倍的时长判为定格。
            source_us = durations_us[-1]
            durations_us[-1] += gap_us
            if item["type"] == "video":
                mode = "slow" if slow and source_us * 10 >= durations_us[-1] else "freeze"
                fills.append({"index": len(materials) - 1, "mode": mode, "source_duration": source_us / 1_000_000})
        narration.append({"url": group["audio"], "duration_ms": target_ms})
    return {"materials": materials, "material_durations": [us / 1_000_000 for us in durations_us],
            "narration": narration, "material_fills": fills}
