"""Versioned API and agent contracts; media observations never imply verified output."""

import hashlib
import json
from datetime import datetime
from typing import Annotated, Literal, Self
from uuid import UUID

from .tools.contracts import SpriteDraft

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    StrictBool,
    StringConstraints,
    model_validator,
    field_serializer,
)

Text = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=8192)
]
Color = Annotated[str, StringConstraints(pattern=r"^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$")]


class Contract(BaseModel):
    """Reject misspelled fields and non-finite values without trimming TSX or copy."""

    model_config = ConfigDict(
        extra="forbid", validate_default=True, allow_inf_nan=False
    )


class CompositionConfig(Contract):
    """Target pixels and frames; bounded even dimensions support the MP4 preview."""

    width: int = Field(default=1080, ge=64, le=3840, multiple_of=2, strict=True)
    height: int = Field(default=1920, ge=64, le=3840, multiple_of=2, strict=True)
    fps: float = Field(default=30, ge=1, le=60)
    duration_in_frames: int = Field(default=150, ge=1, le=1800, strict=True)

    @model_validator(mode="after")
    def bounded_preview(self) -> Self:
        """Limit one preview to thirty seconds and an eight-megapixel canvas."""
        if self.duration_in_frames / self.fps > 30:
            raise ValueError("preview duration must not exceed 30 seconds")
        if self.width * self.height > 8_294_400:
            raise ValueError("canvas must not exceed 8,294,400 pixels")
        return self


class ImageReference(Contract):
    """An uploaded image, resolved and verified by the server rather than by URL."""

    asset_id: UUID


# One chat message carries at most this many reference images.
MAX_MESSAGE_IMAGES = 4


def distinct_images(images: list[ImageReference]) -> list[ImageReference]:
    """Reject the same upload listed twice in one message."""
    if len({image.asset_id for image in images}) != len(images):
        raise ValueError("a message lists the same image more than once")
    return images


MessageImages = Annotated[
    list[ImageReference], Field(max_length=MAX_MESSAGE_IMAGES), AfterValidator(distinct_images)
]


class GenerateTemplateRequest(Contract):
    """Start one Agent project for text or a transparent visual overlay Sprite."""

    description: Text | None = None
    images: MessageImages = Field(default_factory=list)
    composition: CompositionConfig = Field(default_factory=CompositionConfig)
    sprite_kind: Literal["text", "subtitle", "filter_overlay", "video_overlay", "transition_overlay"] = "text"
    # The user asked in the new-chat form for a keyword effect: the text effect gives keyword hits their own look or motion.
    # The Agent reads it from user_intent.original_request for every job of the work (see EXECUTOR_RULES).
    keyword_effect: StrictBool = False
    # Legacy clients request two content groups: two physical lines, or four when the generated effect is bilingual.
    two_tier: StrictBool = False
    # Explicit physical lines; omitted/null lets the Agent choose from the description and references.
    line_count: Annotated[int, Field(strict=True, ge=1, le=4)] | None = None
    # Bilingual subtitles (双语字幕) contain one or two Chinese/English pairs, totaling two or four physical lines.
    bilingual: StrictBool = False

    @model_validator(mode="before")
    @classmethod
    def single_image(cls, data):
        """Read the single ``image`` that stored works and older clients use as a one-image list."""
        if isinstance(data, dict) and "image" in data:
            if "images" in data:
                raise ValueError("send images only, not image and images together")
            data = dict(data)
            image = data.pop("image")
            data["images"] = [] if image is None else [image]
        return data

    @model_validator(mode="after")
    def require_input(self) -> Self:
        """Require input, fixed 30 FPS and a consistent physical line choice for new generations."""
        if self.description is None and not self.images:
            raise ValueError(
                "description or images are required; video is not supported yet"
            )
        if self.composition.fps != 30:
            raise ValueError("new Remotion generations require 30 FPS")
        if self.line_count is not None:
            if self.two_tier:
                raise ValueError("send line_count or legacy two_tier, not both")
            if self.bilingual and self.line_count not in (2, 4):
                raise ValueError("bilingual line_count must be 2 or 4 physical lines")
        return self


class MessageImage(Contract):
    """A reference image the user attached to a chat message, with what that message was."""

    asset_id: UUID
    # "message": attached to the instruction that started the task; "clarification_answer": part of an answer.
    source: Literal["message", "clarification_answer"] = "message"
    # Zero-based index into JobInput.clarifications for an answer image.
    clarification: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def answer_is_bound(self) -> Self:
        """Only an answer image names the clarification it answers, and it must name one."""
        if (self.source == "clarification_answer") != (self.clarification is not None):
            raise ValueError("clarification answer images must name their clarification")
        return self


class TaskInput(Contract):
    """Client-owned retry inputs; workspace snapshots never carry trusted render acceptance."""

    mode: Literal["generate", "edit", "parameters"] = "generate"
    instruction: str | None = Field(default=None, max_length=100_000)
    parameters: dict[str, JsonValue] | None = None
    clarifications: list[str] = Field(default_factory=list, max_length=100)
    images: list[MessageImage] = Field(default_factory=list, max_length=100)
    checkpoint: dict[str, JsonValue] | None = None

    @model_validator(mode="after")
    def bounded_recovery(self) -> Self:
        """Bound replay before enqueue and validate editable files, plans and receipts independently of Outer."""
        if len(self.model_dump_json(include=set(TaskInput.model_fields)).encode()) > 4_000_000:
            raise ValueError("task recovery exceeds 4 MB")
        if self.checkpoint is not None:
            from .checkpoints import validate_client_checkpoint
            validate_client_checkpoint(self.checkpoint)
        return self


class ImagePayload(Contract):
    """A stable local image ID and bytes, transported only to the task's private temporary directory."""

    id: UUID
    data: str = Field(max_length=44_000_000)


class CreateWorkRequest(GenerateTemplateRequest):
    """Creation envelope; image bytes are excluded from the work and queue JSON."""

    assets: list[ImagePayload] = Field(default_factory=list, max_length=12)


class ClientContext(Contract):
    """A device-owned model window, replayed verbatim for one work and its latest finished job."""

    work_id: UUID
    job_id: UUID
    state: str = Field(max_length=240_000)
    request: GenerateTemplateRequest | None = None
    input: TaskInput | None = None
    # Bound to the latest job as well as the work; version changes never silently reuse an unfinished draft.
    base_version_id: UUID | None = None
    questions: list[str] = Field(default_factory=list, max_length=100)
    image_ids: list[UUID] = Field(default_factory=list)
    # All old cloud images must be committed locally before the next request releases their associations.
    legacy_image_ids: list[UUID] = Field(default_factory=list)

    @model_validator(mode="after")
    def valid_window(self) -> Self:
        """Reject injected roles, file references and broken tool exchanges before accepting a job."""
        from .context import Conversation

        Conversation.from_client(self.state)
        return self


class RetryRequest(ClientContext):
    """Retry envelope; keep binary transport separate from the stored context."""

    assets: list[ImagePayload] = Field(default_factory=list, max_length=12)


class JobInput(TaskInput):
    """Durable in-flight state; terminal delivery is pruned after acknowledgement or retention expiry."""

    context: ClientContext | None = None
    request: GenerateTemplateRequest | None = None
    finalized: bool = False


class EditTemplateRequest(Contract):
    """Edit a successful version with natural language (text and/or reference images) or a parameter patch."""

    instruction: Text | None = None
    images: MessageImages = Field(default_factory=list)
    parameters: dict[str, JsonValue] | None = None
    base_version_id: UUID | None = None
    context: ClientContext | None = None
    assets: list[ImagePayload] = Field(default_factory=list, max_length=12)

    @model_validator(mode="after")
    def exactly_one_edit(self) -> Self:
        """Prevent contradictory edits and parameter updates which do nothing."""
        natural = self.instruction is not None or bool(self.images)
        if natural == (self.parameters is not None):
            raise ValueError("provide exactly one of instruction/images or parameters")
        if self.parameters is not None and not self.parameters:
            raise ValueError("parameters must not be empty")
        return self


class TaskMessage(EditTemplateRequest):
    """One conversation input: ask, request a change, or answer a specific outstanding question."""

    reply_to_job_id: UUID | None = None

    @model_validator(mode="after")
    def answer_is_text(self) -> Self:
        """Question replies carry text and/or images and cannot also select an edit base or patch parameters."""
        if self.reply_to_job_id and (
            self.parameters is not None or self.base_version_id is not None
        ):
            raise ValueError("question replies require instruction or images only")
        return self


class TextLayout(Contract):
    """Stable layout uses normalized center coordinates and width on the target canvas."""

    x: float = Field(default=0.5, ge=0, le=1)
    y: float = Field(default=0.5, ge=0, le=1)
    width: float = Field(default=0.85, gt=0, le=1)
    align: Literal["left", "center", "right"] = "center"
    rotation: float = Field(default=0, ge=-360, le=360)


class Stroke(Contract):
    """One outline; multiple entries describe layered text outlines."""

    color: Color = "#000000"
    width: float = Field(default=0, ge=0, le=50)


class Shadow(Contract):
    """One text shadow with offsets and blur in target-canvas pixels."""

    color: Color = "#00000080"
    x: float = Field(default=0, ge=-100, le=100)
    y: float = Field(default=4, ge=-100, le=100)
    blur: float = Field(default=8, ge=0, le=100)


class TextStyle(Contract):
    """Typography uses the managed font family and concrete, editable style values."""

    font_family: Literal["Noto Sans CJK SC"] = "Noto Sans CJK SC"
    font_size: float = Field(default=80, gt=0, le=600)
    font_weight: Literal[400, 700] = 700
    color: Color = "#FFFFFF"
    letter_spacing: float = Field(default=0, ge=-20, le=100)
    line_height: float = Field(default=1.2, ge=0.5, le=3)
    strokes: list[Stroke] = Field(default_factory=list, max_length=4)
    shadows: list[Shadow] = Field(default_factory=list, max_length=4)


class MotionSegment(Contract):
    """A frame-driven effect requirement; the end frame is exclusive."""

    phase: Literal["enter", "hold", "exit"]
    start_frame: int = Field(ge=0, strict=True)
    end_frame: int = Field(gt=0, strict=True)
    description: Text

    @model_validator(mode="after")
    def ordered_frames(self) -> Self:
        """Require a nonempty animation interval."""
        if self.end_frame <= self.start_frame:
            raise ValueError("motion end_frame must be after start_frame")
        return self


class TextLayer(Contract):
    """One editable text region; whitespace in the actual copy is significant."""

    id: Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9_]{0,31}$")]
    text: str = Field(min_length=1, max_length=2000)
    layout: TextLayout = Field(default_factory=TextLayout)
    style: TextStyle = Field(default_factory=TextStyle)
    start_frame: int = Field(default=0, ge=0, strict=True)
    end_frame: int = Field(gt=0, strict=True)
    motion: list[MotionSegment] = Field(default_factory=list, max_length=8)
    decorations: list[Text] = Field(default_factory=list, max_length=8)


class TemplateSpec(Contract):
    """Revisable candidate implementation plan; estimates never override user requirements."""

    schema_version: Literal["1", "2"] = "1"
    name: Text
    description: Text
    composition: CompositionConfig
    sprite_kind: Literal["text", "subtitle", "filter_overlay", "video_overlay", "transition_overlay", "composition"] = "text"
    sprite: SpriteDraft | None = None
    text_layers: list[TextLayer] = Field(default_factory=list, max_length=12)
    visual_parameters: dict[str, str | float | bool] = Field(default_factory=dict, max_length=12)
    visual_motion: list[MotionSegment] = Field(default_factory=list, max_length=8)
    keyword_examples: list[Text] = Field(
        default_factory=list,
        max_length=5,
        description="Literal keywords to highlight, not sample sentences; each must occur at least twice in text_layers[0].text.",
    )
    assumptions: list[Text] = Field(default_factory=list, max_length=20)

    @field_serializer("sprite")
    def serialize_sprite(self, sprite):
        """Preserve PR76 omitted fields while retaining explicitly supplied JSON null parameters."""
        return sprite.model_dump(mode="json", exclude_unset=True) if sprite is not None else None

    @model_validator(mode="after")
    def validate_layers(self) -> Self:
        """Separate text from visual overlays and constrain declared motion to the canvas."""
        if self.schema_version == "2":
            if self.sprite is None or self.sprite_kind != "composition":
                raise ValueError("PR76 versions require the complete composed Sprite")
            expected = self.sprite.composition
            if (self.composition.width, self.composition.height, self.composition.fps, self.composition.duration_in_frames) != (expected.width, expected.height, expected.fps, expected.duration_frames):
                raise ValueError("Sprite and version composition differ")
            if self.text_layers or self.visual_parameters or self.visual_motion or self.keyword_examples:
                raise ValueError("PR76 versions do not use legacy typography fields")
            return self
        if self.sprite is not None or self.sprite_kind == "composition":
            raise ValueError("Composed Sprite requires schema version 2")
        if self.sprite_kind in {"text", "subtitle"}:
            if not self.text_layers or self.visual_parameters or self.visual_motion:
                raise ValueError("text Sprites require text layers and no visual overlay fields")
            if self.sprite_kind == "subtitle":
                if len(self.text_layers) != 1:
                    raise ValueError("subtitle Sprites require exactly one text layer")
                if not self.keyword_examples or any(
                    self.text_layers[0].text.count(word) < 2 for word in self.keyword_examples
                ):
                    raise ValueError(
                        "字幕 keyword_examples 要填关键词本身，不要填示例句子；"
                        "每个关键词须在 text_layers[0].text 中至少出现两次，"
                        "例如 text='这个方法简单，操作也很简单' 时填 ['简单']"
                    )
            if self.sprite_kind == "text" and self.keyword_examples:
                raise ValueError("title Sprites do not declare keyword examples")
        elif self.text_layers or not self.visual_parameters:
            raise ValueError("visual Sprites require scalar parameters and no text layers")
        elif self.keyword_examples:
            raise ValueError("visual Sprites do not declare keyword examples")
        if self.sprite_kind in {"video_overlay", "transition_overlay"} and not any(
            motion.phase != "hold" for motion in self.visual_motion
        ):
            raise ValueError("video and transition Sprites require declared visible motion")
        if self.sprite_kind == "filter_overlay" and not {
            "brightness", "contrast", "saturation"
        } <= self.visual_parameters.keys():
            raise ValueError("filter Sprites require brightness, contrast and saturation controls")
        if any(
            not key.isidentifier() or key.startswith("_") or len(key) > 32
            or key in {"text", "keywords", "start_time", "end_time", "media_url"}
            or isinstance(value, str) and len(value) > 100
            for key, value in self.visual_parameters.items()
        ):
            raise ValueError("visual Sprite parameter name or value is invalid")
        if any(
            not 0 <= motion.start_frame < motion.end_frame <= self.composition.duration_in_frames
            for motion in self.visual_motion
        ):
            raise ValueError("visual motion frames must fit the composition")
        if len({layer.id for layer in self.text_layers}) != len(self.text_layers):
            raise ValueError("text layer IDs must be unique")
        for layer in self.text_layers:
            if not layer.text.strip():
                raise ValueError("text layer copy must not be blank")
            if (
                not 0
                <= layer.start_frame
                < layer.end_frame
                <= self.composition.duration_in_frames
            ):
                raise ValueError("text layer frames must fit the composition")
            if any(
                motion.start_frame < layer.start_frame
                or motion.end_frame > layer.end_frame
                for motion in layer.motion
            ):
                raise ValueError("motion frames must fit their text layer")
        return self


class DialogueOutput(Contract):
    """A user-facing answer or necessary clarification, separate from generated candidates."""

    answer: Text | None = None
    questions: list[Text] = Field(default_factory=list, max_length=5)

    @model_validator(mode="after")
    def one_outcome(self) -> Self:
        """Require exactly one reply kind; a reply cannot claim to contain a candidate."""
        if (self.answer is not None) == bool(self.questions):
            raise ValueError("choose answer or nonempty questions")
        return self


class AnswerReview(Contract):
    """Independent assessment of a proposed answer against user input and accepted facts."""

    status: Literal["pass", "fail", "unknown"]
    detail: str = Field(min_length=1, max_length=3000)


class TemplateCandidate(Contract):
    """Untrusted model output; schema and rendering checks are performed separately."""

    tsx_code: str = Field(min_length=1, max_length=100_000)
    config_schema: dict[str, JsonValue]
    default_config: dict[str, JsonValue]


class Check(Contract):
    """A host-owned verdict cites its diagnostics and optional preview frame."""

    name: str
    source: Literal["host", "visual_model"] = "host"
    status: Literal["pass", "fail", "unknown"]
    detail: str
    frame: int | None = Field(
        default=None,
        description="Actual Remotion frame number from supplied frames, not an image position or list index.",
    )


class VisualCheck(Check):
    """Expose allowed review dimensions in JSON Schema so a model cannot invent check names."""

    name: Literal["text", "layout", "style", "motion", "scope"]
    status: Literal["pass", "fail", "unknown", "conflict"]
    requirement_source: str | None = Field(
        default=None,
        max_length=300,
        description="Full JSON pointer such as /user_intent/instruction or /user_intent/original_request/description, or /reference_images/N (zero-based). Never candidate_plan.",
    )
    requirement_quote: str | None = Field(
        default=None,
        max_length=1500,
        description="Exact requirement excerpt, or a specific observation from the referenced original image.",
    )
    target: str | None = Field(
        default=None,
        max_length=200,
        description="Affected text layer id, or canvas for an explicitly composition-wide requirement.",
    )
    observed: str | None = Field(default=None, max_length=2000)
    mismatch: str | None = Field(default=None, max_length=2000)
    missing_evidence: list[str] = Field(default_factory=list, max_length=8)
    requested_frames: list[Annotated[int, Field(ge=0, strict=True)]] = Field(
        default_factory=list, max_length=8
    )


class VisualReview(Contract):
    """Visual findings are assessments, never inferred from compiler success."""

    checks: list[VisualCheck] = Field(min_length=5, max_length=5)

    @model_validator(mode="after")
    def complete_review(self) -> Self:
        """A reviewer must assess every acceptance dimension exactly once."""
        names = [check.name for check in self.checks]
        if len(names) != 5 or set(names) != {
            "text",
            "layout",
            "style",
            "motion",
            "scope",
        }:
            raise ValueError(
                "review must cover text, layout, style, motion, and scope exactly once"
            )
        return self


class ValidationReport(Contract):
    """Every check is bound to code, configuration, specification, fonts, and runtime."""

    profile: Literal["legacy", "v2"] = "legacy"
    fingerprint: str
    artifacts: dict[str, str] = Field(default_factory=dict)
    checks: list[Check] = Field(default_factory=list)
    frames: list[int] = Field(default_factory=list)
    runtime: dict[str, str] = Field(default_factory=dict)

    @property
    def render_passed(self) -> bool:
        """User parameter revisions need fresh runnable artifacts, not model approval of their appearance."""
        if self.profile == "v2":
            return self._contract_passed()
        required = {
            "configuration",
            "source_policy",
            "typescript",
            "bundle",
            "render",
            "interactive_bundle",
            "export_source",
            "export_default_render",
            "repeat_render",
            "determinism",
            "export_defaults",
            "media_metadata",
        }
        return (
            len({check.name for check in self.checks}) == len(self.checks)
            and required
            <= {check.name for check in self.checks if check.source == "host"}
            and all(check.status == "pass" for check in self.checks)
        )

    @property
    def passed(self) -> bool:
        """Unknown or missing required evidence cannot approve a candidate."""
        if self.profile == "v2":
            return self._contract_passed()
        required = {
            "configuration",
            "source_policy",
            "typescript",
            "bundle",
            "render",
            "determinism",
            "media_metadata",
            "transparency",
            "parameter_behavior",
            "motion_evidence",
            "visual_text",
            "visual_layout",
            "visual_style",
            "visual_motion",
            "visual_scope",
        }
        return (
            len({check.name for check in self.checks}) == len(self.checks)
            and required <= {check.name for check in self.checks}
            and all(check.status == "pass" for check in self.checks)
        )

    def _contract_passed(self) -> bool:
        """Require actual runtime checks and sealed presentation construction for PR76 versions."""
        required = {"code_validation", "runtime_validation", "presentation_bundle", "export_source"}
        return (
            len({check.name for check in self.checks}) == len(self.checks)
            and required <= {check.name for check in self.checks if check.source == "host"}
            and all(check.status == "pass" for check in self.checks)
        )


def validation_fingerprint(
    candidate: TemplateCandidate, spec: TemplateSpec, runtime: dict[str, str]
) -> str:
    """Bind evidence to all inputs, including font bytes and renderer dependency versions."""
    payload = {
        "candidate": candidate.model_dump(),
        "spec": spec.model_dump(),
        "runtime": runtime,
    }
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest()


class Asset(Contract):
    """A verified, normalized uploaded image, addressed independently of its filename."""

    id: UUID
    media_type: Literal["image/png"] = "image/png"
    width: int
    height: int
    sha256: str
    created_at: datetime


class TemplateProject(Contract):
    """One template task pointing to a verified generation or runnable user parameter revision."""

    id: UUID
    request: GenerateTemplateRequest | None = None
    current_version_id: UUID | None = None
    created_at: datetime
    updated_at: datetime


class TemplateVersion(Contract):
    """Immutable result with provenance; user revisions retain their last agent baseline."""

    id: UUID
    project_id: UUID
    job_id: UUID
    number: int
    base_version_id: UUID | None
    source: Literal["agent", "user_parameters", "sprite_reuse"] = "agent"
    reused_sprite_id: str | None = None
    agent_base_version_id: UUID | None = None
    candidate: TemplateCandidate
    spec: TemplateSpec
    validation: ValidationReport
    created_at: datetime


class JobError(Contract):
    """A public error code and actionable message, excluding provider secrets."""

    code: str
    message: str


class JobReply(Contract):
    """What a finished free-form task tells the user: what it built, how it read anything ambiguous and where to go next."""

    summary: Text
    choices: list[Text] = Field(default_factory=list, max_length=5)
    suggestions: list[Text] = Field(default_factory=list, max_length=5)


class GenerationJob(Contract):
    """One queued execution; questions and failures retain candidate artifacts."""

    id: UUID
    project_id: UUID
    status: Literal[
        "queued",
        "running",
        "succeeded",
        "answered",
        "failed",
        "cancelled",
        "interrupted",
        "needs_input",
    ]
    stage: Literal[
        "queued", "analyzing", "generating", "validating", "repairing", "finished"
    ]
    base_version_id: UUID | None = None
    result_version_id: UUID | None = None
    attempts: int = 0
    questions: list[str] = Field(default_factory=list)
    answer: Text | None = None
    error: JobError | None = None
    usage: dict[str, int] = Field(default_factory=dict)
    # The Agent's own reply to a successful free-form task, shown instead of the fixed success text.
    reply: JobReply | None = None
    created_at: datetime
    updated_at: datetime

    @model_validator(mode="after")
    def answer_is_terminal_without_version(self) -> Self:
        """A public answer has no render result or outstanding questions; other states cannot publish it."""
        if self.status == "answered":
            if (
                self.answer is None
                or self.result_version_id is not None
                or self.questions
            ):
                raise ValueError(
                    "answered requires an answer without a version or questions"
                )
        elif self.answer is not None:
            raise ValueError("only answered jobs may contain an answer")
        return self




class PublicJob(Contract):
    """User-visible execution state excludes internal repairs, evidence, usage and diagnostics."""

    id: UUID
    project_id: UUID
    status: str
    result_version_id: UUID | None
    questions: list[str]
    message: str | None = None

    @classmethod
    def from_job(cls, job: GenerationJob):
        """Expose reviewed answers and terminal notices while keeping candidate diagnostics private."""
        return cls(
            id=job.id,
            project_id=job.project_id,
            status=job.status,
            result_version_id=job.result_version_id,
            questions=job.questions,
            message="本次未能完成模板，请重试；已有结果仍可使用。"
            if job.status in {"failed", "interrupted"}
            else job.answer
            if job.status == "answered"
            else None,
        )


class PublicVersion(Contract):
    """Accepted template payload; internal acceptance reports never enter the API contract."""

    id: UUID
    project_id: UUID
    number: int
    source: Literal["agent", "user_parameters", "sprite_reuse"] = "agent"
    reused_sprite_id: str | None = None
    candidate: TemplateCandidate
    spec: TemplateSpec
    created_at: datetime

    @classmethod
    def from_version(cls, version: TemplateVersion):
        """Select only reusable successful template data."""
        return cls.model_validate(version.model_dump(include=set(cls.model_fields)))
