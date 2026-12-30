"""合成请求、状态和业务快照校验；空视频地址归一化，非空 URL 保留原始签名。"""

from datetime import datetime
from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import (
    BaseModel, ConfigDict, Field, TypeAdapter, ValidationInfo, field_validator, model_validator,
)
from pydantic.alias_generators import to_camel
from pydantic.json_schema import SkipJsonSchema

from .public_http import MediaURL, PublicURL, media_url

PositiveSeconds = Annotated[float, Field(gt=0, allow_inf_nan=False)]
Status = Literal["queued", "processing", "succeeded", "failed"]
Stage = Literal[
    "queued", "template", "asr", "segmentation", "translation", "matching", "assembling", "submitting",
    "rendering", "uploading", "completed", "failed",
]


class APIModel(BaseModel):
    """HTTP 模型统一使用 camelCase；兼容字段接收但不参与合成。"""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="ignore")


class Material(APIModel):
    """标准模式的匹配候选或纯素材模式的顺序画面，类型由调用方明确声明。"""

    file_url: MediaURL
    type: Literal["video", "image"]


class BackgroundMusic(APIModel):
    """音乐关闭时不校验或访问地址；开启时必须提供有效 URL 和有限增益。"""

    audio_switch: bool = False
    audio_url: str | None = None
    volume: float = Field(default=0.1, ge=0, le=1, allow_inf_nan=False)

    @model_validator(mode="after")
    def enabled_url(self) -> Self:
        """仅启用音乐时要求可提交给 IMS 的媒体地址。"""
        if self.audio_switch:
            media_url(self.audio_url or "")
        return self


class PackRules(APIModel):
    """仅背景音乐生效，null 表示关闭；其余包装开关被忽略。"""

    background_music: BackgroundMusic | None = Field(default_factory=BackgroundMusic)


class ProcessRules(APIModel):
    """无语音纯素材指定总秒数，端侧分镜可按素材顺序额外指定每镜秒数。"""

    video_duration: PositiveSeconds | None = Field(default=None, strict=True)
    shot_durations: list[Annotated[float, Field(strict=True, ge=0.1, le=600, multiple_of=0.1)]] | None = Field(
        default=None, min_length=1, max_length=6000, exclude_if=lambda value: value is None,
    )


class CompositionRequest(APIModel):
    """合成输入含可选终态通知地址；原声音量、水印、卡片和其他控制字段暂不生效。"""

    request_id: UUID | None = None
    text: str | None = Field(default=None, max_length=20000)
    copy_text: str | None = Field(default=None, alias="copy", max_length=20000, exclude=True)
    composition_mode: SkipJsonSchema[Literal["standard", "materials_voice", "materials_silent", "segmented"]] = "materials_silent"
    video_url: MediaURL | None = None
    audio_url: MediaURL | None = None
    overlay_url: PublicURL | None = None
    style_id: UUID
    title: str | None = None
    materials: list[Material] = Field(default_factory=list, description="standard 省略或传空数组为纯数字人口播，非空数组才匹配素材。纯素材模式要求非空数组并按序使用。")
    pack_rules: PackRules = Field(default_factory=PackRules)
    process_rules: ProcessRules = Field(default_factory=ProcessRules)
    callback_url: MediaURL | None = None

    @property
    def needs_matching(self) -> bool:
        """受理和恢复使用同一规则，只有提供候选素材的标准口播才发起匹配。"""
        return self.composition_mode == "standard" and bool(self.materials)

    @classmethod
    def from_snapshot(cls, value: dict) -> Self:
        """内部恢复读取已存模式；旧快照仍按原视频地址规则解释，不能使用新请求规则。"""
        return cls.model_validate(value, context={"snapshot": True})

    @model_validator(mode="before")
    @classmethod
    def resolve_mode_and_copy(cls, value, info: ValidationInfo):
        """新请求先按文案来源判定模式再合并正文；调用方不能指定内部模式。"""
        if isinstance(value, dict):
            value = value.copy()
            # 在 URL 校验和旧快照模式判定前，将空视频或叠加地址视为未提供。
            for key in ("videoUrl", "video_url", "overlayUrl", "overlay_url"):
                if value.get(key) == "":
                    value[key] = None
            text, copy = (None if isinstance(item, str) and not item.strip() else item
                          for item in (value.get("text"), value.get("copy", value.get("copy_text"))))
            audio = value.get("audioUrl", value.get("audio_url"))
            mode = "materials_voice" if audio is not None else "materials_silent"
            if info.context and info.context.get("snapshot"):
                if value.get("videoUrl", value.get("video_url")) is not None:
                    mode = "standard"
                mode = value.get("compositionMode", value.get("composition_mode", mode))
            else:
                if text is not None and copy is not None:
                    raise ValueError("text 和 copy 不能同时非空")
                if (text is not None or copy is not None) and audio is None:
                    raise ValueError("提供口播文案时必须提供 audioUrl")
                if text is not None:
                    mode = "standard"
            value.update(text=text if text is not None else copy, copy=copy, compositionMode=mode)
        return value

    @model_validator(mode="after")
    def mode_fields(self) -> Self:
        """按模式检查真实依赖；纯素材不需要数字人视频，无语音不需要配音或文案。"""
        shots = self.process_rules.shot_durations
        if shots is not None:
            if not self.overlay_url or self.composition_mode not in ("materials_voice", "materials_silent"):
                raise ValueError("shotDurations 仅适用于带 overlayUrl 的纯素材任务")
            if len(shots) != len(self.materials):
                raise ValueError("分镜时长数量须与素材数量一致")
            # 与客户端相同，先累加十分之一秒整数，避免多镜小数求和漂移。
            total = sum(round(seconds * 10) for seconds in shots) / 10
            if total > 600:
                raise ValueError("分镜总时长不能超过 600 秒")
            if self.composition_mode == "materials_silent" and total != self.process_rules.video_duration:
                raise ValueError("分镜总时长须与 videoDuration 一致")
        if self.composition_mode == "segmented":
            # 仅分段入口构造此快照，各组音视频已单独校验，实际使用的画面在探测后写入。
            if not self.text:
                raise ValueError("分段混剪缺少分组文案")
            return self
        if self.composition_mode == "standard":
            if not self.text or not self.video_url:
                raise ValueError("standard 模式需要文案和 videoUrl")
        elif not self.materials:
            raise ValueError("纯素材模式需要非空 materials")
        if self.composition_mode == "materials_silent":
            if self.process_rules.video_duration is None:
                raise ValueError("无语音模式需要 processRules.videoDuration")
        elif not self.audio_url or not self.audio_url.startswith("https://"):
            raise ValueError("audioUrl 必须是 HTTPS 直链")
        return self


class AcceptedResponse(APIModel):
    """创建接口返回操作结果和本地任务标识，查询接口保持独立响应结构。"""

    code: Literal[200] = 200
    message: Literal["操作成功"] = "操作成功"
    data: UUID


class OverlayUploadResponse(APIModel):
    """客户端透明叠加视频直传响应：返回按 SHA-256 内容寻址的公开 ZOS 地址、复用标记及媒体元数据。"""

    overlay_url: MediaURL
    duration: PositiveSeconds
    width: int = Field(gt=0)
    height: int = Field(gt=0)
    fps: PositiveSeconds
    frames: int = Field(gt=0)
    bytes: int = Field(gt=0)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    reused: bool = False


class MaterialCheckItem(APIModel):
    """单条本地镜头素材秒传检查项：由客户端先算 SHA-256、字节大小与扩展名。"""

    sha256: str = Field(pattern=r"^[0-9a-fA-F]{64}$")
    size: int = Field(gt=0, le=200 * 1024 * 1024)
    ext: str = Field(min_length=1, max_length=16)

    @field_validator("ext")
    @classmethod
    def valid_ext(cls, value: str) -> str:
        """校验扩展名在受支持的视频/图片白名单内并规范化为小写。"""
        cleaned = value.strip().lower().lstrip(".")
        if cleaned not in {"mp4", "mov", "webm", "mkv", "jpg", "jpeg", "png", "webp"}:
            raise ValueError("不支持的素材扩展名")
        return cleaned


class MaterialCheckRequest(APIModel):
    """批量检查本地镜头素材是否已在 ZOS 存在（单次最多 50 条）。"""

    items: list[MaterialCheckItem] = Field(min_length=1, max_length=50)


class MaterialCheckResult(APIModel):
    """单条秒传检查结果：命中时直接返回公开 fileUrl。"""

    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    exists: bool
    file_url: MediaURL | None = None
    type: Literal["video", "image"]


class MaterialCheckResponse(APIModel):
    """批量秒传检查响应，与请求条目保持同序。"""

    items: list[MaterialCheckResult]


class MaterialUploadResponse(APIModel):
    """本地镜头素材上传至 ZOS 后的响应，支持内容哈希去重复用标记。"""

    file_url: MediaURL
    type: Literal["video", "image"]
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    bytes: int = Field(gt=0)
    reused: bool = False


class TtsShotItem(APIModel):
    """单镜口播输入：支持 0.1 秒精度时长，空口播镜只推进时钟。"""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid", str_strip_whitespace=True)
    text: str = Field(default="", max_length=600)
    duration_seconds: float = Field(strict=True, ge=0.1, le=600, allow_inf_nan=False)

    @field_validator("text")
    @classmethod
    def single_line_or_empty(cls, value: str) -> str:
        """非空口播保持单行有效文字，便于与对应分镜字幕一一对齐。"""
        if not value:
            return ""
        if len(value.splitlines()) != 1 or not any(ch.isalnum() for ch in value):
            raise ValueError("非空口播必须为单行有效文字")
        return value

    @field_validator("duration_seconds")
    @classmethod
    def tenth_second_precision(cls, value: float) -> float:
        """与端侧分镜一致，要求为不小于 0.1 的十分之一秒数（上限 600 秒）。"""
        ticks = round(value * 10)
        if ticks < 1 or ticks > 6000 or abs(value * 10 - ticks) > 1e-6:
            raise ValueError("单镜时长须为 0.1～600 秒的十分之一秒数")
        return round(ticks / 10, 1)


class StoryboardScript(APIModel):
    """分镜口播脚本：至少包含一镜有效口播，总长不超过 600 秒。"""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")
    shots: list[TtsShotItem] = Field(min_length=1, max_length=100)

    @model_validator(mode="after")
    def check_totals(self) -> Self:
        """校验总时长、总字数及至少存在一条有效口播。"""
        total_ticks = sum(round(item.duration_seconds * 10) for item in self.shots)
        if total_ticks > 6000:
            raise ValueError("分镜配音总时长不能超过 600 秒")
        spoken = [item.text for item in self.shots if item.text]
        if not spoken:
            raise ValueError("请至少填写一个分镜的口播文案")
        if len("\n".join(spoken)) > 20000:
            raise ValueError("分镜总口播字数不能超过 20000")
        return self


class TtsSynthesizeRequest(StoryboardScript):
    """复用逐镜脚本，指定千问配音音色与语言。"""

    voice: Literal["Cherry", "Serena", "Ethan", "Chelsie", "Dylan", "Jada", "Sunny"] = "Cherry"
    language_type: Literal["Chinese", "English", "Auto"] = "Chinese"


class TtsSynthesizeResponse(APIModel):
    """千问 TTS 合成并发布至 ZOS 的响应，可直接回填为合成请求的 audioUrl。"""

    audio_url: MediaURL
    duration: PositiveSeconds
    bytes: int = Field(gt=0)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    voice: str
    reused: bool = False


class PlaygroundRequest(APIModel):
    """操练场选择样本与模板；可选请求 UUID 标识一次提交，供响应丢失后安全重试。"""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")
    mode: Literal["standard", "materials_voice", "materials_silent"]
    style_id: UUID
    request_id: UUID | None = None


class Result(APIModel):
    """成片实际秒数与新任务的 ZOS 地址；历史记录仍可返回 IMS 临时地址。"""

    video_url: MediaURL
    duration_seconds: PositiveSeconds


class TaskError(BaseModel):
    """可公开的固定错误摘要，不包含供应商响应、输入地址或凭证。"""

    code: str
    message: str
    stage: str


class TaskResponse(APIModel):
    """查询仅暴露任务状态，不暴露输入或供应商内部快照。"""

    task_id: UUID
    status: Status
    stage: Stage
    result: Result | None = None
    error: TaskError | None = None
    created_at: datetime
    updated_at: datetime


class SubtitlePart(BaseModel):
    """切片内部保留问号的字幕文字及连续秒制区间；不发送给素材匹配。"""

    text: str = Field(min_length=1)
    start_time: float = Field(ge=0, allow_inf_nan=False, strict=True)
    end_time: PositiveSeconds = Field(strict=True)


class Segment(BaseModel):
    """切片保留素材匹配字段；字幕短句只供合成使用，序列化匹配请求时排除。"""

    segment_id: int = Field(gt=0, strict=True)
    text: str = Field(min_length=1)
    start_time: float = Field(ge=0, allow_inf_nan=False, strict=True)
    end_time: PositiveSeconds = Field(strict=True)
    keyword: str
    level: int = Field(ge=1, le=2, strict=True)
    group_id: list[Annotated[int, Field(gt=0, strict=True)]] = Field(min_length=2, max_length=2)
    # 英文仅供渲染，序列化素材匹配请求时排除。
    text_en: str | None = Field(default=None, exclude=True)
    keyword_en: str = Field(default="", exclude=True)
    subtitle_parts: list[SubtitlePart] | None = Field(default=None, min_length=1, exclude=True)

    @model_validator(mode="after")
    def valid_segment(self) -> Self:
        """校验句内序号，并保证字幕短句覆盖原片段且时间首尾衔接。"""
        if self.group_id[0] > self.group_id[1]:
            raise ValueError("片段组内序号不能超过总数")
        if self.subtitle_parts and (
            self.subtitle_parts[0].start_time != self.start_time
            or self.subtitle_parts[-1].end_time != self.end_time
            or any(left.end_time != right.start_time for left, right in zip(self.subtitle_parts, self.subtitle_parts[1:]))
            or any(part.start_time >= part.end_time for part in self.subtitle_parts)
        ):
            raise ValueError("字幕短句时间必须在原切片内首尾衔接")
        return self


class MatchedSegment(BaseModel):
    """匹配业务片段的已知字段；无 URL 表示未命中，命中必须声明媒体类型。"""

    segment_id: int = Field(gt=0, strict=True)
    text: str = Field(min_length=1)
    start_time: float = Field(ge=0, allow_inf_nan=False)
    end_time: PositiveSeconds
    matched_candidate_url: MediaURL | None = None
    matched_candidate_type: Literal["video", "image"] | None = None
    # 素材服务按音频排好的画面区间，可跨过其后未命中的片段；旧回执没有这两个字段时按字幕区间播放。
    matched_candidate_start_time: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    matched_candidate_end_time: float | None = Field(default=None, ge=0, allow_inf_nan=False)

    @model_validator(mode="after")
    def matched_type(self) -> Self:
        """不通过扩展名或匹配分数猜媒体类型；播放区间须成对出现且终点晚于起点。"""
        if self.matched_candidate_url and self.matched_candidate_type is None:
            raise ValueError("命中素材缺少类型")
        start, end = self.matched_candidate_start_time, self.matched_candidate_end_time
        if (start is None) != (end is None) or (start is not None and end <= start):
            raise ValueError("素材播放区间必须成对出现且终点晚于起点")
        return self


class MatchResult(BaseModel):
    """匹配成功业务对象；额外的供应商字段不进入任务快照。"""

    segments: list[MatchedSegment] = Field(min_length=1)


class MatchCallback(BaseModel):
    """素材服务回调使用上游 taskId；成功必须提供可校验的片段结果。"""

    taskId: str = Field(min_length=1, max_length=200)
    status: Literal["success", "failed"]
    result: MatchResult | None = None

    @model_validator(mode="after")
    def success_result(self) -> Self:
        """失败仅记录固定摘要，成功不能用空对象代替匹配结果。"""
        if self.status == "success" and self.result is None:
            raise ValueError("匹配成功回调缺少 result")
        return self
