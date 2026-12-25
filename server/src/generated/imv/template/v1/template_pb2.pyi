import datetime

from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class EffectAsset(_message.Message):
    __slots__ = ("id", "category", "name", "effect_id", "parameters", "preview_url")
    class ParametersEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: str
        def __init__(self, key: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...
    ID_FIELD_NUMBER: _ClassVar[int]
    CATEGORY_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    EFFECT_ID_FIELD_NUMBER: _ClassVar[int]
    PARAMETERS_FIELD_NUMBER: _ClassVar[int]
    PREVIEW_URL_FIELD_NUMBER: _ClassVar[int]
    id: str
    category: str
    name: str
    effect_id: str
    parameters: _containers.ScalarMap[str, str]
    preview_url: str
    def __init__(self, id: _Optional[str] = ..., category: _Optional[str] = ..., name: _Optional[str] = ..., effect_id: _Optional[str] = ..., parameters: _Optional[_Mapping[str, str]] = ..., preview_url: _Optional[str] = ...) -> None: ...

class RemotionStringList(_message.Message):
    __slots__ = ("values",)
    VALUES_FIELD_NUMBER: _ClassVar[int]
    values: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, values: _Optional[_Iterable[str]] = ...) -> None: ...

class RemotionParameterOverride(_message.Message):
    __slots__ = ("key", "string_value", "number_value", "bool_value", "string_list_value")
    KEY_FIELD_NUMBER: _ClassVar[int]
    STRING_VALUE_FIELD_NUMBER: _ClassVar[int]
    NUMBER_VALUE_FIELD_NUMBER: _ClassVar[int]
    BOOL_VALUE_FIELD_NUMBER: _ClassVar[int]
    STRING_LIST_VALUE_FIELD_NUMBER: _ClassVar[int]
    key: str
    string_value: str
    number_value: float
    bool_value: bool
    string_list_value: RemotionStringList
    def __init__(self, key: _Optional[str] = ..., string_value: _Optional[str] = ..., number_value: _Optional[float] = ..., bool_value: _Optional[bool] = ..., string_list_value: _Optional[_Union[RemotionStringList, _Mapping]] = ...) -> None: ...

class RemotionTransform(_message.Message):
    __slots__ = ("x", "y", "scale", "rotation", "opacity")
    X_FIELD_NUMBER: _ClassVar[int]
    Y_FIELD_NUMBER: _ClassVar[int]
    SCALE_FIELD_NUMBER: _ClassVar[int]
    ROTATION_FIELD_NUMBER: _ClassVar[int]
    OPACITY_FIELD_NUMBER: _ClassVar[int]
    x: float
    y: float
    scale: float
    rotation: float
    opacity: float
    def __init__(self, x: _Optional[float] = ..., y: _Optional[float] = ..., scale: _Optional[float] = ..., rotation: _Optional[float] = ..., opacity: _Optional[float] = ...) -> None: ...

class RemotionTrackEditor(_message.Message):
    __slots__ = ("parameters", "transform", "business_target", "fixed_text", "fixed_text_en")
    PARAMETERS_FIELD_NUMBER: _ClassVar[int]
    TRANSFORM_FIELD_NUMBER: _ClassVar[int]
    BUSINESS_TARGET_FIELD_NUMBER: _ClassVar[int]
    FIXED_TEXT_FIELD_NUMBER: _ClassVar[int]
    FIXED_TEXT_EN_FIELD_NUMBER: _ClassVar[int]
    parameters: _containers.RepeatedCompositeFieldContainer[RemotionParameterOverride]
    transform: RemotionTransform
    business_target: str
    fixed_text: str
    fixed_text_en: str
    def __init__(self, parameters: _Optional[_Iterable[_Union[RemotionParameterOverride, _Mapping]]] = ..., transform: _Optional[_Union[RemotionTransform, _Mapping]] = ..., business_target: _Optional[str] = ..., fixed_text: _Optional[str] = ..., fixed_text_en: _Optional[str] = ...) -> None: ...

class EffectTemplateEditor(_message.Message):
    __slots__ = ("title", "subtitle", "bubble_text", "title_size", "subtitle_size", "bubble_size", "title_x", "title_y", "subtitle_x", "subtitle_y", "bubble_x", "bubble_y", "title_flower", "subtitle_flower", "bubble", "filter", "vfx", "transition", "title_in", "title_out", "title_loop", "subtitle_in", "subtitle_out", "subtitle_loop", "bubble_in", "bubble_out", "bubble_loop", "title_in_duration", "title_out_duration", "subtitle_in_duration", "subtitle_out_duration", "bubble_in_duration", "bubble_out_duration", "subtitle_keyword_bold", "subtitle_keyword_italic", "subtitle_keyword_underline", "subtitle_keyword_strikeout", "subtitle_keyword_color", "title_keyword", "title_keyword_bold", "title_keyword_italic", "title_keyword_underline", "title_keyword_strikeout", "title_keyword_color", "title_keyword_size", "subtitle_keyword_size", "remotion", "title_font", "subtitle_font")
    TITLE_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_FIELD_NUMBER: _ClassVar[int]
    BUBBLE_TEXT_FIELD_NUMBER: _ClassVar[int]
    TITLE_SIZE_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_SIZE_FIELD_NUMBER: _ClassVar[int]
    BUBBLE_SIZE_FIELD_NUMBER: _ClassVar[int]
    TITLE_X_FIELD_NUMBER: _ClassVar[int]
    TITLE_Y_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_X_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_Y_FIELD_NUMBER: _ClassVar[int]
    BUBBLE_X_FIELD_NUMBER: _ClassVar[int]
    BUBBLE_Y_FIELD_NUMBER: _ClassVar[int]
    TITLE_FLOWER_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_FLOWER_FIELD_NUMBER: _ClassVar[int]
    BUBBLE_FIELD_NUMBER: _ClassVar[int]
    FILTER_FIELD_NUMBER: _ClassVar[int]
    VFX_FIELD_NUMBER: _ClassVar[int]
    TRANSITION_FIELD_NUMBER: _ClassVar[int]
    TITLE_IN_FIELD_NUMBER: _ClassVar[int]
    TITLE_OUT_FIELD_NUMBER: _ClassVar[int]
    TITLE_LOOP_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_IN_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_OUT_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_LOOP_FIELD_NUMBER: _ClassVar[int]
    BUBBLE_IN_FIELD_NUMBER: _ClassVar[int]
    BUBBLE_OUT_FIELD_NUMBER: _ClassVar[int]
    BUBBLE_LOOP_FIELD_NUMBER: _ClassVar[int]
    TITLE_IN_DURATION_FIELD_NUMBER: _ClassVar[int]
    TITLE_OUT_DURATION_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_IN_DURATION_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_OUT_DURATION_FIELD_NUMBER: _ClassVar[int]
    BUBBLE_IN_DURATION_FIELD_NUMBER: _ClassVar[int]
    BUBBLE_OUT_DURATION_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_KEYWORD_BOLD_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_KEYWORD_ITALIC_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_KEYWORD_UNDERLINE_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_KEYWORD_STRIKEOUT_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_KEYWORD_COLOR_FIELD_NUMBER: _ClassVar[int]
    TITLE_KEYWORD_FIELD_NUMBER: _ClassVar[int]
    TITLE_KEYWORD_BOLD_FIELD_NUMBER: _ClassVar[int]
    TITLE_KEYWORD_ITALIC_FIELD_NUMBER: _ClassVar[int]
    TITLE_KEYWORD_UNDERLINE_FIELD_NUMBER: _ClassVar[int]
    TITLE_KEYWORD_STRIKEOUT_FIELD_NUMBER: _ClassVar[int]
    TITLE_KEYWORD_COLOR_FIELD_NUMBER: _ClassVar[int]
    TITLE_KEYWORD_SIZE_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_KEYWORD_SIZE_FIELD_NUMBER: _ClassVar[int]
    REMOTION_FIELD_NUMBER: _ClassVar[int]
    TITLE_FONT_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_FONT_FIELD_NUMBER: _ClassVar[int]
    title: str
    subtitle: str
    bubble_text: str
    title_size: int
    subtitle_size: int
    bubble_size: int
    title_x: float
    title_y: float
    subtitle_x: float
    subtitle_y: float
    bubble_x: float
    bubble_y: float
    title_flower: str
    subtitle_flower: str
    bubble: str
    filter: str
    vfx: str
    transition: str
    title_in: str
    title_out: str
    title_loop: str
    subtitle_in: str
    subtitle_out: str
    subtitle_loop: str
    bubble_in: str
    bubble_out: str
    bubble_loop: str
    title_in_duration: float
    title_out_duration: float
    subtitle_in_duration: float
    subtitle_out_duration: float
    bubble_in_duration: float
    bubble_out_duration: float
    subtitle_keyword_bold: bool
    subtitle_keyword_italic: bool
    subtitle_keyword_underline: bool
    subtitle_keyword_strikeout: bool
    subtitle_keyword_color: str
    title_keyword: str
    title_keyword_bold: bool
    title_keyword_italic: bool
    title_keyword_underline: bool
    title_keyword_strikeout: bool
    title_keyword_color: str
    title_keyword_size: int
    subtitle_keyword_size: int
    remotion: RemotionTrackEditor
    title_font: str
    subtitle_font: str
    def __init__(self, title: _Optional[str] = ..., subtitle: _Optional[str] = ..., bubble_text: _Optional[str] = ..., title_size: _Optional[int] = ..., subtitle_size: _Optional[int] = ..., bubble_size: _Optional[int] = ..., title_x: _Optional[float] = ..., title_y: _Optional[float] = ..., subtitle_x: _Optional[float] = ..., subtitle_y: _Optional[float] = ..., bubble_x: _Optional[float] = ..., bubble_y: _Optional[float] = ..., title_flower: _Optional[str] = ..., subtitle_flower: _Optional[str] = ..., bubble: _Optional[str] = ..., filter: _Optional[str] = ..., vfx: _Optional[str] = ..., transition: _Optional[str] = ..., title_in: _Optional[str] = ..., title_out: _Optional[str] = ..., title_loop: _Optional[str] = ..., subtitle_in: _Optional[str] = ..., subtitle_out: _Optional[str] = ..., subtitle_loop: _Optional[str] = ..., bubble_in: _Optional[str] = ..., bubble_out: _Optional[str] = ..., bubble_loop: _Optional[str] = ..., title_in_duration: _Optional[float] = ..., title_out_duration: _Optional[float] = ..., subtitle_in_duration: _Optional[float] = ..., subtitle_out_duration: _Optional[float] = ..., bubble_in_duration: _Optional[float] = ..., bubble_out_duration: _Optional[float] = ..., subtitle_keyword_bold: _Optional[bool] = ..., subtitle_keyword_italic: _Optional[bool] = ..., subtitle_keyword_underline: _Optional[bool] = ..., subtitle_keyword_strikeout: _Optional[bool] = ..., subtitle_keyword_color: _Optional[str] = ..., title_keyword: _Optional[str] = ..., title_keyword_bold: _Optional[bool] = ..., title_keyword_italic: _Optional[bool] = ..., title_keyword_underline: _Optional[bool] = ..., title_keyword_strikeout: _Optional[bool] = ..., title_keyword_color: _Optional[str] = ..., title_keyword_size: _Optional[int] = ..., subtitle_keyword_size: _Optional[int] = ..., remotion: _Optional[_Union[RemotionTrackEditor, _Mapping]] = ..., title_font: _Optional[str] = ..., subtitle_font: _Optional[str] = ...) -> None: ...

class EffectTrack(_message.Message):
    __slots__ = ("id", "target", "start_mode", "start", "duration", "editor", "sprite_id", "transition_boundary", "text_target", "language", "enabled")
    ID_FIELD_NUMBER: _ClassVar[int]
    TARGET_FIELD_NUMBER: _ClassVar[int]
    START_MODE_FIELD_NUMBER: _ClassVar[int]
    START_FIELD_NUMBER: _ClassVar[int]
    DURATION_FIELD_NUMBER: _ClassVar[int]
    EDITOR_FIELD_NUMBER: _ClassVar[int]
    SPRITE_ID_FIELD_NUMBER: _ClassVar[int]
    TRANSITION_BOUNDARY_FIELD_NUMBER: _ClassVar[int]
    TEXT_TARGET_FIELD_NUMBER: _ClassVar[int]
    LANGUAGE_FIELD_NUMBER: _ClassVar[int]
    ENABLED_FIELD_NUMBER: _ClassVar[int]
    id: str
    target: str
    start_mode: str
    start: float
    duration: float
    editor: EffectTemplateEditor
    sprite_id: str
    transition_boundary: int
    text_target: str
    language: str
    enabled: bool
    def __init__(self, id: _Optional[str] = ..., target: _Optional[str] = ..., start_mode: _Optional[str] = ..., start: _Optional[float] = ..., duration: _Optional[float] = ..., editor: _Optional[_Union[EffectTemplateEditor, _Mapping]] = ..., sprite_id: _Optional[str] = ..., transition_boundary: _Optional[int] = ..., text_target: _Optional[str] = ..., language: _Optional[str] = ..., enabled: _Optional[bool] = ...) -> None: ...

class TrackList(_message.Message):
    __slots__ = ("tracks",)
    TRACKS_FIELD_NUMBER: _ClassVar[int]
    tracks: _containers.RepeatedCompositeFieldContainer[EffectTrack]
    def __init__(self, tracks: _Optional[_Iterable[_Union[EffectTrack, _Mapping]]] = ...) -> None: ...

class ScreenPoint(_message.Message):
    __slots__ = ("x", "y")
    X_FIELD_NUMBER: _ClassVar[int]
    Y_FIELD_NUMBER: _ClassVar[int]
    x: float
    y: float
    def __init__(self, x: _Optional[float] = ..., y: _Optional[float] = ...) -> None: ...

class ScreenWindow(_message.Message):
    __slots__ = ("x", "y", "width", "height", "fit", "radius", "border_width", "border_color")
    X_FIELD_NUMBER: _ClassVar[int]
    Y_FIELD_NUMBER: _ClassVar[int]
    WIDTH_FIELD_NUMBER: _ClassVar[int]
    HEIGHT_FIELD_NUMBER: _ClassVar[int]
    FIT_FIELD_NUMBER: _ClassVar[int]
    RADIUS_FIELD_NUMBER: _ClassVar[int]
    BORDER_WIDTH_FIELD_NUMBER: _ClassVar[int]
    BORDER_COLOR_FIELD_NUMBER: _ClassVar[int]
    x: float
    y: float
    width: float
    height: float
    fit: str
    radius: float
    border_width: float
    border_color: str
    def __init__(self, x: _Optional[float] = ..., y: _Optional[float] = ..., width: _Optional[float] = ..., height: _Optional[float] = ..., fit: _Optional[str] = ..., radius: _Optional[float] = ..., border_width: _Optional[float] = ..., border_color: _Optional[str] = ...) -> None: ...

class CircleAvatar(_message.Message):
    __slots__ = ("start", "duration", "border_width", "border_color")
    START_FIELD_NUMBER: _ClassVar[int]
    DURATION_FIELD_NUMBER: _ClassVar[int]
    BORDER_WIDTH_FIELD_NUMBER: _ClassVar[int]
    BORDER_COLOR_FIELD_NUMBER: _ClassVar[int]
    start: float
    duration: float
    border_width: float
    border_color: str
    def __init__(self, start: _Optional[float] = ..., duration: _Optional[float] = ..., border_width: _Optional[float] = ..., border_color: _Optional[str] = ...) -> None: ...

class SplitScreen(_message.Message):
    __slots__ = ("enabled", "background_color", "material", "avatar", "subtitle", "subtitle_en", "layout", "circle_avatar")
    ENABLED_FIELD_NUMBER: _ClassVar[int]
    BACKGROUND_COLOR_FIELD_NUMBER: _ClassVar[int]
    MATERIAL_FIELD_NUMBER: _ClassVar[int]
    AVATAR_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_EN_FIELD_NUMBER: _ClassVar[int]
    LAYOUT_FIELD_NUMBER: _ClassVar[int]
    CIRCLE_AVATAR_FIELD_NUMBER: _ClassVar[int]
    enabled: bool
    background_color: str
    material: ScreenWindow
    avatar: ScreenWindow
    subtitle: ScreenPoint
    subtitle_en: ScreenPoint
    layout: str
    circle_avatar: CircleAvatar
    def __init__(self, enabled: _Optional[bool] = ..., background_color: _Optional[str] = ..., material: _Optional[_Union[ScreenWindow, _Mapping]] = ..., avatar: _Optional[_Union[ScreenWindow, _Mapping]] = ..., subtitle: _Optional[_Union[ScreenPoint, _Mapping]] = ..., subtitle_en: _Optional[_Union[ScreenPoint, _Mapping]] = ..., layout: _Optional[str] = ..., circle_avatar: _Optional[_Union[CircleAvatar, _Mapping]] = ...) -> None: ...

class AvatarEffects(_message.Message):
    __slots__ = ("opening_enabled", "opening_duration", "circle_scale", "feather", "remove_background", "opening_start")
    OPENING_ENABLED_FIELD_NUMBER: _ClassVar[int]
    OPENING_DURATION_FIELD_NUMBER: _ClassVar[int]
    CIRCLE_SCALE_FIELD_NUMBER: _ClassVar[int]
    FEATHER_FIELD_NUMBER: _ClassVar[int]
    REMOVE_BACKGROUND_FIELD_NUMBER: _ClassVar[int]
    OPENING_START_FIELD_NUMBER: _ClassVar[int]
    opening_enabled: bool
    opening_duration: float
    circle_scale: float
    feather: float
    remove_background: bool
    opening_start: float
    def __init__(self, opening_enabled: _Optional[bool] = ..., opening_duration: _Optional[float] = ..., circle_scale: _Optional[float] = ..., feather: _Optional[float] = ..., remove_background: _Optional[bool] = ..., opening_start: _Optional[float] = ...) -> None: ...

class FrameMaskGradient(_message.Message):
    __slots__ = ("enabled", "end_color", "direction", "range")
    ENABLED_FIELD_NUMBER: _ClassVar[int]
    END_COLOR_FIELD_NUMBER: _ClassVar[int]
    DIRECTION_FIELD_NUMBER: _ClassVar[int]
    RANGE_FIELD_NUMBER: _ClassVar[int]
    enabled: bool
    end_color: str
    direction: str
    range: int
    def __init__(self, enabled: _Optional[bool] = ..., end_color: _Optional[str] = ..., direction: _Optional[str] = ..., range: _Optional[int] = ...) -> None: ...

class FrameMaskBar(_message.Message):
    __slots__ = ("enabled", "height", "color", "gradient", "image_id", "image_fit")
    ENABLED_FIELD_NUMBER: _ClassVar[int]
    HEIGHT_FIELD_NUMBER: _ClassVar[int]
    COLOR_FIELD_NUMBER: _ClassVar[int]
    GRADIENT_FIELD_NUMBER: _ClassVar[int]
    IMAGE_ID_FIELD_NUMBER: _ClassVar[int]
    IMAGE_FIT_FIELD_NUMBER: _ClassVar[int]
    enabled: bool
    height: float
    color: str
    gradient: FrameMaskGradient
    image_id: str
    image_fit: str
    def __init__(self, enabled: _Optional[bool] = ..., height: _Optional[float] = ..., color: _Optional[str] = ..., gradient: _Optional[_Union[FrameMaskGradient, _Mapping]] = ..., image_id: _Optional[str] = ..., image_fit: _Optional[str] = ...) -> None: ...

class FrameMask(_message.Message):
    __slots__ = ("top", "bottom")
    TOP_FIELD_NUMBER: _ClassVar[int]
    BOTTOM_FIELD_NUMBER: _ClassVar[int]
    top: FrameMaskBar
    bottom: FrameMaskBar
    def __init__(self, top: _Optional[_Union[FrameMaskBar, _Mapping]] = ..., bottom: _Optional[_Union[FrameMaskBar, _Mapping]] = ...) -> None: ...

class AvatarPreview(_message.Message):
    __slots__ = ("x", "y", "source")
    X_FIELD_NUMBER: _ClassVar[int]
    Y_FIELD_NUMBER: _ClassVar[int]
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    x: float
    y: float
    source: int
    def __init__(self, x: _Optional[float] = ..., y: _Optional[float] = ..., source: _Optional[int] = ...) -> None: ...

class SaveTemplateRequest(_message.Message):
    __slots__ = ("name", "description", "effect_ids", "transition_duration_seconds", "tracks", "template_id", "transition_mode", "transition_enabled", "split_screen", "avatar_effects", "frame_mask", "avatar_preview", "cover_source")
    NAME_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    EFFECT_IDS_FIELD_NUMBER: _ClassVar[int]
    TRANSITION_DURATION_SECONDS_FIELD_NUMBER: _ClassVar[int]
    TRACKS_FIELD_NUMBER: _ClassVar[int]
    TEMPLATE_ID_FIELD_NUMBER: _ClassVar[int]
    TRANSITION_MODE_FIELD_NUMBER: _ClassVar[int]
    TRANSITION_ENABLED_FIELD_NUMBER: _ClassVar[int]
    SPLIT_SCREEN_FIELD_NUMBER: _ClassVar[int]
    AVATAR_EFFECTS_FIELD_NUMBER: _ClassVar[int]
    FRAME_MASK_FIELD_NUMBER: _ClassVar[int]
    AVATAR_PREVIEW_FIELD_NUMBER: _ClassVar[int]
    COVER_SOURCE_FIELD_NUMBER: _ClassVar[int]
    name: str
    description: str
    effect_ids: _containers.RepeatedScalarFieldContainer[str]
    transition_duration_seconds: float
    tracks: TrackList
    template_id: str
    transition_mode: str
    transition_enabled: bool
    split_screen: SplitScreen
    avatar_effects: AvatarEffects
    frame_mask: FrameMask
    avatar_preview: AvatarPreview
    cover_source: str
    def __init__(self, name: _Optional[str] = ..., description: _Optional[str] = ..., effect_ids: _Optional[_Iterable[str]] = ..., transition_duration_seconds: _Optional[float] = ..., tracks: _Optional[_Union[TrackList, _Mapping]] = ..., template_id: _Optional[str] = ..., transition_mode: _Optional[str] = ..., transition_enabled: _Optional[bool] = ..., split_screen: _Optional[_Union[SplitScreen, _Mapping]] = ..., avatar_effects: _Optional[_Union[AvatarEffects, _Mapping]] = ..., frame_mask: _Optional[_Union[FrameMask, _Mapping]] = ..., avatar_preview: _Optional[_Union[AvatarPreview, _Mapping]] = ..., cover_source: _Optional[str] = ...) -> None: ...

class TemplateCover(_message.Message):
    __slots__ = ("revision", "published_revision", "url", "source")
    REVISION_FIELD_NUMBER: _ClassVar[int]
    PUBLISHED_REVISION_FIELD_NUMBER: _ClassVar[int]
    URL_FIELD_NUMBER: _ClassVar[int]
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    revision: str
    published_revision: str
    url: str
    source: str
    def __init__(self, revision: _Optional[str] = ..., published_revision: _Optional[str] = ..., url: _Optional[str] = ..., source: _Optional[str] = ...) -> None: ...

class TemplateRecord(_message.Message):
    __slots__ = ("name", "description", "effect_ids", "transition_duration_seconds", "tracks", "template_id", "effects", "created_at", "updated_at", "transition_mode", "transition_enabled", "split_screen", "avatar_effects", "frame_mask", "avatar_preview", "cover")
    NAME_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    EFFECT_IDS_FIELD_NUMBER: _ClassVar[int]
    TRANSITION_DURATION_SECONDS_FIELD_NUMBER: _ClassVar[int]
    TRACKS_FIELD_NUMBER: _ClassVar[int]
    TEMPLATE_ID_FIELD_NUMBER: _ClassVar[int]
    EFFECTS_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_FIELD_NUMBER: _ClassVar[int]
    UPDATED_AT_FIELD_NUMBER: _ClassVar[int]
    TRANSITION_MODE_FIELD_NUMBER: _ClassVar[int]
    TRANSITION_ENABLED_FIELD_NUMBER: _ClassVar[int]
    SPLIT_SCREEN_FIELD_NUMBER: _ClassVar[int]
    AVATAR_EFFECTS_FIELD_NUMBER: _ClassVar[int]
    FRAME_MASK_FIELD_NUMBER: _ClassVar[int]
    AVATAR_PREVIEW_FIELD_NUMBER: _ClassVar[int]
    COVER_FIELD_NUMBER: _ClassVar[int]
    name: str
    description: str
    effect_ids: _containers.RepeatedScalarFieldContainer[str]
    transition_duration_seconds: float
    tracks: TrackList
    template_id: str
    effects: _containers.RepeatedCompositeFieldContainer[EffectAsset]
    created_at: _timestamp_pb2.Timestamp
    updated_at: _timestamp_pb2.Timestamp
    transition_mode: str
    transition_enabled: bool
    split_screen: SplitScreen
    avatar_effects: AvatarEffects
    frame_mask: FrameMask
    avatar_preview: AvatarPreview
    cover: TemplateCover
    def __init__(self, name: _Optional[str] = ..., description: _Optional[str] = ..., effect_ids: _Optional[_Iterable[str]] = ..., transition_duration_seconds: _Optional[float] = ..., tracks: _Optional[_Union[TrackList, _Mapping]] = ..., template_id: _Optional[str] = ..., effects: _Optional[_Iterable[_Union[EffectAsset, _Mapping]]] = ..., created_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., updated_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., transition_mode: _Optional[str] = ..., transition_enabled: _Optional[bool] = ..., split_screen: _Optional[_Union[SplitScreen, _Mapping]] = ..., avatar_effects: _Optional[_Union[AvatarEffects, _Mapping]] = ..., frame_mask: _Optional[_Union[FrameMask, _Mapping]] = ..., avatar_preview: _Optional[_Union[AvatarPreview, _Mapping]] = ..., cover: _Optional[_Union[TemplateCover, _Mapping]] = ...) -> None: ...

class TemplateSummary(_message.Message):
    __slots__ = ("template_id", "name", "description", "created_at", "updated_at", "title", "subtitle", "track_count", "validation_error", "cover")
    TEMPLATE_ID_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_FIELD_NUMBER: _ClassVar[int]
    UPDATED_AT_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    SUBTITLE_FIELD_NUMBER: _ClassVar[int]
    TRACK_COUNT_FIELD_NUMBER: _ClassVar[int]
    VALIDATION_ERROR_FIELD_NUMBER: _ClassVar[int]
    COVER_FIELD_NUMBER: _ClassVar[int]
    template_id: str
    name: str
    description: str
    created_at: _timestamp_pb2.Timestamp
    updated_at: _timestamp_pb2.Timestamp
    title: str
    subtitle: str
    track_count: int
    validation_error: str
    cover: TemplateCover
    def __init__(self, template_id: _Optional[str] = ..., name: _Optional[str] = ..., description: _Optional[str] = ..., created_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., updated_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., title: _Optional[str] = ..., subtitle: _Optional[str] = ..., track_count: _Optional[int] = ..., validation_error: _Optional[str] = ..., cover: _Optional[_Union[TemplateCover, _Mapping]] = ...) -> None: ...

class ListTemplatesResponse(_message.Message):
    __slots__ = ("templates",)
    TEMPLATES_FIELD_NUMBER: _ClassVar[int]
    templates: _containers.RepeatedCompositeFieldContainer[TemplateSummary]
    def __init__(self, templates: _Optional[_Iterable[_Union[TemplateSummary, _Mapping]]] = ...) -> None: ...

class GetTemplateResponse(_message.Message):
    __slots__ = ("template",)
    TEMPLATE_FIELD_NUMBER: _ClassVar[int]
    template: TemplateRecord
    def __init__(self, template: _Optional[_Union[TemplateRecord, _Mapping]] = ...) -> None: ...

class SaveTemplateResponse(_message.Message):
    __slots__ = ("template",)
    TEMPLATE_FIELD_NUMBER: _ClassVar[int]
    template: TemplateRecord
    def __init__(self, template: _Optional[_Union[TemplateRecord, _Mapping]] = ...) -> None: ...
