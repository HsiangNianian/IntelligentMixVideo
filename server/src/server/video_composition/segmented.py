"""ME / TC 分段混剪：接收上游已选好的媒体，按各段配音定长，生成共用合成时间线的输入。"""

from math import floor
from typing import Annotated, Literal, Self
from uuid import UUID

from fastapi import HTTPException
from pydantic import Field, model_validator
from pydantic_settings import SettingsError

from ..template.schema import Template
from . import media
from .errors import CompositionError
from .schema import APIModel, CompositionRequest, MediaURL
from .settings import SegmentedSettings


class GroupMaterial(APIModel):
    """组内按序取用的素材。视频使用实际流时长，图片可显式指定秒数。"""

    material_url: MediaURL
    type: Literal["video", "image"] = "video"
    duration: float = Field(default=0, ge=0, strict=True, allow_inf_nan=False)


class Subdivision(APIModel):
    """上游提供一段口播和对应画面，标注秒数只作参考。"""

    subdivision_audio_url: MediaURL
    subdivision_copy: str = Field(min_length=1, max_length=20000, pattern=r"\S")
    duration: float | None = Field(default=None, ge=0, strict=True, allow_inf_nan=False)
    materials: list[GroupMaterial] = Field(min_length=1)


class SegmentedRequest(APIModel):
    """分段入口独有的头尾、分组和包装字段。兼容旧包中的顶层 audioUrl，配音只取各段。"""

    style_id: UUID | Annotated[str, Field(pattern=r"^[0-9a-fA-F]{24}$")]
    material_edit_type: Literal[3, 4] = 3
    open_video: MediaURL
    open_audio: MediaURL
    end_video: MediaURL
    end_audio: MediaURL
    subdivisions: list[Subdivision] = Field(min_length=1)
    opening_copy: str | None = None
    ending_copy: str | None = None
    copy_text: str | None = Field(default=None, alias="copy", max_length=20000)
    title: str | None = None
    key_words: list[str] = Field(default_factory=list)
    background_music: MediaURL | None = None
    callback_url: MediaURL | None = None

    @model_validator(mode="after")
    def resolve_captions(self) -> Self:
        """旧包用完整文案中唯一的连续中段定位头尾；无法定位时要求调用方明确提供。"""
        middle = "".join(group.subdivision_copy for group in self.subdivisions)
        if self.copy_text and (self.opening_copy is None or self.ending_copy is None):
            if self.copy_text.count(middle) != 1:
                raise ValueError("无法从 copy 确定头尾文案，请提供 openingCopy 和 endingCopy")
            opening, _, ending = self.copy_text.partition(middle)
            if self.opening_copy is None:
                self.opening_copy = opening
            if self.ending_copy is None:
                self.ending_copy = ending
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
    """确认配音有音频流，优先读首轨时长，缺失时使用音频文件总长。"""
    try:
        result = await media.ffprobe_json(url, timeout, "-select_streams", "a:0", "-show_entries",
                                          "stream=duration:format=duration")
        duration = result["streams"][0].get("duration")
        if duration in (None, "N/A"):
            duration = result["format"]["duration"]
        milliseconds = floor(float(duration) * 1000 + 1e-7)
        if milliseconds <= 0:
            raise ValueError("配音不足一毫秒")
        return milliseconds
    except (OSError, TimeoutError, ValueError, OverflowError, IndexError, KeyError, TypeError) as exc:
        raise CompositionError("audio_probe_failed", "无法读取分段配音的实际时长", "assembling") from exc


async def plan_groups(groups: list[dict], timeout: float, fps: int) -> dict:
    """用整数毫秒独立铺满每组，够长即停。相同视频只探测一次，每次出镜从源零点开始。"""
    materials, durations, narration = [], [], []
    video_ms = {}
    for index, group in enumerate(groups):
        target = await audio_duration_ms(group["audio"], timeout)
        remaining = target
        for item in group["materials"]:
            url = item["material_url"]
            if item["type"] == "image":
                available = floor((item["duration"] or 3) * 1000)
            else:
                if url not in video_ms:
                    video_ms[url] = floor(await media.video_duration(url, timeout) * 1000 + 1e-7)
                available = video_ms[url]
            if available <= 0:
                raise CompositionError("material_probe_failed", "分段画面不足一毫秒", "assembling")
            used = min(available, remaining)
            materials.append({"fileUrl": url, "type": item["type"]})
            durations.append(used / 1000)
            remaining -= used
            if remaining == 0:
                break
        if remaining:
            # 数字人视频按帧结束，允许头尾少于一帧的舍入差；更大缺口不能静默截掉口播。
            if index in (0, len(groups) - 1) and remaining * fps < 1000:
                target -= remaining
            else:
                label = "片头" if index == 0 else "片尾" if index == len(groups) - 1 else f"中段第 {index} 组"
                raise CompositionError("materials_duration_insufficient", f"{label}画面不足以覆盖配音", "assembling")
        narration.append({"url": group["audio"], "duration_ms": target})
    return {"materials": materials, "material_durations": durations, "narration": narration}
