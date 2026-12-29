"""合成任务的 Remotion 适配：固定资产快照 → 业务实例 → 整段透明视频。

任务状态由 video_composition 保存；共享 Remotion 的隔离渲染器与名额，不建立第二套任务。
"""
import asyncio
from dataclasses import dataclass
import hashlib
import json
import logging
import math
import shutil
import traceback
from pathlib import Path
from time import perf_counter
from uuid import UUID

from generated.imv.sprite.v1 import sprite_pb2 as pb
from google.protobuf.json_format import MessageToDict, ParseDict
from pydantic import TypeAdapter

from ..remotion_templates import sprites
from ..remotion_templates.categories import LINE_START_MAX_FRAMES, bilingual as is_bilingual, content_line_count, line_count
from ..remotion_templates.placement import resolve as resolve_placement
from ..template.split_screen import SplitScreen
from ..template.schema import EffectTrack, RemotionTrackEditor, active_tracks
from ..template.timing import resolve_track, to_frames
from ..template.transitions import select_transitions
from .remotion_content import ContentError, dynamic_duration, english_max_length, resolve_config, roles
from ..remotion_templates.retiming import RetimingError, retime_source
from ..remotion_templates.overlay_render import Overlay, OverlayError, environment_problem, fit_texts, measured, overlay_ranges, record_performance, render_ims_overlay
from ..remotion_templates.sprite_router import sprite_runtime
from ..remotion_templates.render_resources import RenderCapacityTimeout
from . import execution_log
from .errors import CompositionError
from .playback import material_intervals, visible_split_intervals
from .schema import CompositionRequest, Segment
from .settings import ZosSettings
from .text_events import bilingual_blocks, subtitle_blocks, subtitle_events
from .transitions import keyword_transitions
from .zos import object_prefix, upload_public

logger = logging.getLogger(__name__)


def preserve_failure(work: Path, error: Exception) -> None:
    """清理前将私有诊断存入任务 errors/；异常正文写入成功后附加相对路径，随任务统一清理。"""
    destination = execution_log.LOG_ROOT / "video_composition" / work.name / "errors"
    destination.mkdir(parents=True, exist_ok=True, mode=0o700)
    detail = "".join(traceback.format_exception(error))
    cause, seen = error, set()
    while cause is not None and id(cause) not in seen:
        seen.add(id(cause))
        # 异常文本不含子进程输出，例如打包器缺少依赖或拒绝导入的原因只在 stderr 里。
        if isinstance(stderr := getattr(cause, "stderr", None), str) and stderr:
            detail += f"\n[{type(cause).__name__} stderr]\n{stderr[-20000:]}"
        cause = cause.__cause__ or cause.__context__
    detail = execution_log.sanitize(detail)
    path = execution_log.write_diagnostic(destination, detail, "remotion-error-")
    error.detail_log_path = f"errors/{path.name}"
    worker_log = work / "media" / "worker.log"
    if not worker_log.is_file():
        worker_log = work / "worker.log"
    if worker_log.is_file():
        content = execution_log.sanitize(worker_log.read_text(encoding="utf-8", errors="replace"))
        if not isinstance(content, str):
            content = json.dumps(content, ensure_ascii=False)
        execution_log.write_diagnostic(destination, content, "remotion-worker-")


async def snapshot(template) -> dict:
    """从本单 IMS 模板的 remotion 轨道固定引用和 MySQL 发布副本，恢复时不重读。"""
    def read():
        """数据库和源码校验在工作线程内执行；空模板不初始化 Remotion 运行时。"""
        placements, publications = [], {}
        for track in active_tracks(template.tracks):
            if track.target != "remotion":
                continue
            if not template.transition_enabled and track.transition_boundary is not None:
                continue
            asset_id = str(track.sprite_id)
            if asset_id not in publications:
                publications[asset_id] = MessageToDict(sprites.get(asset_id), preserving_proto_field_name=True)
            placements.append({"id": track.id, "sprite_id": asset_id, "start": track.start, "start_mode": track.start_mode,
                               "duration": track.duration, "text_target": track.text_target, "language": track.language,
                               "transition_boundary": track.transition_boundary,
                               "editor": track.editor.remotion.model_dump(mode="json", exclude_none=True) if track.editor.remotion else {}})
        return {"revision": template.updated_at.isoformat(), "placements": placements, "assets": publications}
    try:
        return await asyncio.to_thread(read)
    except Exception as exc:
        raise CompositionError("remotion_asset_unavailable", "Remotion 资产无法读取", "template") from exc


def placement_target(placement: dict, sprite: pb.PublishedSprite) -> str:
    """按固定文字、对象槽位或旧用途识别摆放；视觉资产默认透明装饰，类型不符明确失败。"""
    # 旧任务固定的私有快照仍可恢复，新任务只写模板轨道参数。
    editor = RemotionTrackEditor.model_validate(placement.get("editor", {}))
    legacy = {"SPRITE_TARGET_TITLE": "title", "SPRITE_TARGET_SUBTITLE": "subtitle",
              "SPRITE_TARGET_FILTER": "decoration", "SPRITE_TARGET_VIDEO_EFFECT": "decoration"}
    target = placement.get("text_target") or editor.business_target or legacy.get(placement.get("target"))
    if editor.fixed_text is not None:
        target = "fixed"
    if target is None and sprite.kind in {pb.SPRITE_KIND_FILTER_OVERLAY, pb.SPRITE_KIND_VIDEO_OVERLAY,
                                         pb.SPRITE_KIND_TRANSITION_OVERLAY}:
        target = "decoration"
    if target is None:
        raise ContentError("请先为 Remotion 资产选择标题、字幕、AI 气泡字或透明装饰用途")
    if (sprite.kind == pb.SPRITE_KIND_TEXT) != (target in {"title", "subtitle", "fixed"}):
        raise ContentError("字效请选择标题、字幕或 AI 气泡字，视觉资产请选择透明装饰")
    return target


def active_placements(data: dict) -> list[dict]:
    """恢复同样以本单模板快照里的英文开关为准，旧摆放默认中文。"""
    enabled = {track["target"] for track in data.get("template", {}).get("tracks", [])
               if track.get("language") == "en" and track.get("enabled", True) and track["target"] in {"title", "subtitle"}}
    split = data.get("request", {}).get("compositionMode", "standard") == "standard" and (data.get("template", {}).get("split_screen") or {}).get("enabled")
    return [item for item in (data.get("remotion") or {}).get("placements", [])
            if not (split and item.get("transition_boundary") is not None)
            if item.get("language", "zh") != "en" or item.get("text_target") in enabled]


def _placement_timing(data: dict, duration: float, placement: dict, sprite: pb.PublishedSprite, target: str) -> tuple[float, float]:
    """翻译和渲染共用起点与时长。旧字幕覆盖全片，新槽位跟随文字对象并忽略 IMS 动画。"""
    if not placement.get("text_target"):
        if target == "subtitle":
            return 0, duration
        return placement.get("start", 0), placement.get("duration") or sprite.canvas.preview_frames / sprite.canvas.fps
    language = placement.get("language", "zh")
    text_track = next((track for track in data.get("template", {}).get("tracks", [])
                       if track.get("target") == target and track.get("language", "zh") == language), None)
    if text_track is None:
        raise ContentError("Remotion 字效缺少所作用的文字对象")
    track = EffectTrack.model_validate(text_track).model_copy(update={"target": "remotion"})
    applied = resolve_track(track, duration, data["output"]["fps"])
    end = duration if target == "title" and track.duration is None and applied.end > applied.start else applied.end
    return applied.start, end - applied.start


@dataclass(frozen=True)
class BilingualPlacement:
    """保留每个双语摆放的独立约束，待画面时长确定后计算可见区间。"""

    target: str
    maximum: int
    rows: int
    placement: dict
    sprite: pb.PublishedSprite


def bilingual_placements(data: dict, *, subtitles: bool, title: bool) -> list[BilingualPlacement]:
    """只读取本次需要翻译的冻结双语摆放，固定文案和没有英文上限的资产不参与。"""
    bindings = []
    for placement in active_placements(data):
        if placement.get("language", "zh") != "zh":
            continue
        asset = data["remotion"]["assets"][placement["sprite_id"]]
        schema = json.loads(asset.get("config_schema_json") or "{}")
        maximum = english_max_length(schema)
        if maximum is None:
            continue
        sprite = ParseDict(asset, pb.PublishedSprite())
        target = placement_target(placement, sprite)
        if (target == "subtitle" and subtitles) or (target == "title" and title):
            bindings.append(BilingualPlacement(target, maximum, content_line_count(schema), placement, sprite))
    return bindings


def translation_limits(
    data: dict, bindings: list[BilingualPlacement], segments: list[dict],
) -> tuple[dict[str, int], dict[int, int], int]:
    """仅约束会显示的译文。返回提示词上限、每个切片的最小上限与标题组数，跨截点仍校验整句。"""
    limits, cues = {}, {}
    title_rows = 1
    if not bindings:
        return limits, cues, title_rows
    duration = min(data["duration_ms"], data.get("avatar_probe_ms", data["duration_ms"])) / 1000
    for binding in bindings:
        start, length = _placement_timing(data, duration, binding.placement, binding.sprite, binding.target)
        end = min(duration, start + length)
        if binding.target == "title":
            if start < end:
                limits["title"] = min(limits.get("title", binding.maximum), binding.maximum)
                title_rows = max(title_rows, binding.rows)
            continue
        for item in segments:
            if max(start, item["start_time"]) < min(end, item["end_time"]):
                key = item["segment_id"]
                cues[key] = min(cues.get(key, binding.maximum), binding.maximum)
    if cues:
        limits["subtitle"] = min(cues.values())
    return limits, cues, title_rows


def bilingual_title_lines(title: str, english: str, rows: int) -> tuple[list[str], list[str]]:
    """忽略空行，四行资产先核对中英配对，再把多出的行合并到最后一组。"""
    texts = [part.strip() for part in title.split("\n") if part.strip()]
    translations = [part.strip() for part in english.split("\n") if part.strip()]
    if rows > 1 and len(texts) != len(translations):
        raise ContentError("双栏双语标题的中英文分行必须一一对应")
    if len(texts) > rows:
        texts = texts[:rows - 1] + [" ".join(texts[rows - 1:])]
    if len(translations) > rows:
        translations = translations[:rows - 1] + [" ".join(translations[rows - 1:])]
    return texts, translations


async def require_environment(data: dict) -> None:
    """快照里有会实际渲染的摆放时，在付费 ASR／切片前确认隔离渲染环境；客户端已提供透明叠加或无可见内容时不要求。"""
    request = CompositionRequest.from_snapshot(data["request"])
    if request.overlay_url:
        return
    saved = data.get("remotion") or {}
    placements = active_placements(data)
    if data.get("template", {}).get("transition_enabled") is False:
        placements = [item for item in placements if item.get("transition_boundary") is None]
    if not placements:
        return
    try:
        targets = {placement_target(placement, ParseDict(saved["assets"][placement["sprite_id"]], pb.PublishedSprite()))
                   for placement in placements}
    except ContentError as exc:
        raise CompositionError("remotion_asset_not_adapted", str(exc), "template") from exc
    title = bool(request.title and request.title.strip())
    subtitle = bool(request.text) and request.composition_mode != "materials_silent"
    if not (targets & {"decoration", "fixed"} or ("title" in targets and title) or ("subtitle" in targets and subtitle)):
        return
    try:
        problem = environment_problem((await sprite_runtime()).settings)
    except Exception as exc:
        raise CompositionError("remotion_render_environment_unavailable", "Remotion 渲染环境不可用", "template") from exc
    if problem:
        raise CompositionError("remotion_render_environment_unavailable", "Remotion 渲染环境不可用", "template")


def plan(data: dict, max_seconds: float, *, timeline: dict | None = None, transition_seed: str = "") -> Overlay | None:
    """根据已保存业务快照展开字幕；示例时长不限制字幕，空内容不产生实例。"""
    saved = data.get("remotion")
    # 历史任务没有快照时延续原流程，不能恢复时偷偷读取新的模板绑定。
    if not saved or not active_placements(data):
        return None
    request = CompositionRequest.from_snapshot(data["request"])
    duration = data["duration_ms"] / 1000
    if not math.isfinite(duration) or duration <= 0:
        raise OverlayError("duration_invalid", "成片时长无效")
    width, height, fps = (data["output"][key] for key in ("width", "height", "fps"))
    frames = max(1, math.ceil(duration * fps - 1e-8))
    publications = {key: ParseDict(value, pb.PublishedSprite()) for key, value in saved["assets"].items()}
    segments = TypeAdapter(list[Segment]).validate_python(data.get("segmentation", {}).get("segments", []))
    spoken = request.composition_mode != "materials_silent" and bool(request.text)
    title_keyword = data.get("segmentation", {}).get("title_keyword", "")
    instances = []
    timed_sources = {}
    placements = sorted(active_placements(data), key=lambda item: item.get("order", 0))
    template = data.get("template", {})
    layout = SplitScreen.model_validate(template["split_screen"]) if request.composition_mode == "standard" and (template.get("split_screen") or {}).get("enabled") else None
    intervals = []
    if layout and not (layout.layout == "circle" and not data.get("avatar_opening")):
        # 与 IMS 共用扣除圆形蒙版后的同屏区间，换算到帧后再合并不足一帧的间隙。
        materials = material_intervals(data.get("matches", []), duration)
        for start, end in visible_split_intervals(materials.values(), data.get("avatar_opening"), layout=layout, duration=duration, fps=fps):
            a, b = to_frames(start, fps), to_frames(end, fps)
            if a >= b:
                continue
            if intervals and intervals[-1][1] == a:
                intervals[-1] = (intervals[-1][0], b)
            else:
                intervals.append((a, b))
    english_subtitle = any(track.get("target") == "subtitle" and track.get("language") == "en" and track.get("enabled", True)
                           for track in template.get("tracks", []))
    # 双语字效（双语字幕）自己显示中英两种语言，它所作用对象的英文字效不再单独渲染，否则英文会出现两次。
    bilingual_targets = {item["text_target"] for item in placements if item.get("text_target")
                         and item.get("language", "zh") != "en" and item.get("sprite_id") in publications
                         and is_bilingual(json.loads(publications[item["sprite_id"]].config_schema_json))}
    if bilingual_targets:
        placements = [item for item in placements
                      if not (item.get("language") == "en" and item.get("text_target") in bilingual_targets)]
    if template.get("transition_enabled") is False:
        placements = [item for item in placements if item.get("transition_boundary") is None]
    use_keywords = data.get("keyword_transitions", False) or bool(data.get("material_fills"))
    if (use_keywords or template.get("transition_mode") is not None) and any(item.get("transition_boundary") is not None for item in placements):
        if timeline is None:
            raise ContentError("Remotion 转场缺少最终素材时间线")
        clips = timeline["VideoTracks"][0]["VideoTrackClips"]
        selected = keyword_transitions(template, clips, segments if spoken else [], data.get("matches", []),
                                       standard=request.composition_mode == "standard", fps=fps,
                                       seed=transition_seed, assets=saved["assets"],
                                       duration=duration if data.get("transition_spacing", False) else None,
                                       ordered=data.get("transition_spacing") == "ordered",
                                       material_fills=data.get("material_fills")) \
            if use_keywords else select_transitions(template["tracks"], len(clips) - 1, template["transition_mode"], transition_seed)
        expanded = []
        for placement in placements:
            if placement.get("transition_boundary") is None:
                expanded.append(placement)
            else:
                expanded.extend({**placement, "transition_boundary": boundary,
                                 **({"duration": item["duration"]} if use_keywords else {})}
                                for item, boundary in selected if item["id"] == placement["id"])
        placements = expanded
    for placement in placements:
        editor = RemotionTrackEditor.model_validate(placement.get("editor", {}))
        sprite = publications[placement["sprite_id"]]
        language = placement.get("language", "zh")
        target = placement_target(placement, sprite)
        if hashlib.sha256(sprite.tsx_code.encode()).hexdigest() != sprite.code_sha256:
            raise ContentError("Remotion 资产快照源码校验失败")
        try:
            config, host = resolve_placement(sprite, editor)
        except ValueError as exc:
            raise ContentError(str(exc)) from exc
        # 固定文字也使用字效时钟、排版预检与内容注入，显示长度与气泡区间一致。
        schema = json.loads(sprite.config_schema_json)
        is_text = sprite.kind == pb.SPRITE_KIND_TEXT
        fixed_clock = is_text and not dynamic_duration(schema)
        start, length_seconds = _placement_timing(data, duration, placement, sprite, target)
        boundary = placement.get("transition_boundary")
        if boundary is not None:
            if sprite.kind != pb.SPRITE_KIND_TRANSITION_OVERLAY:
                raise ContentError("只有 Remotion 转场可以指定视频交界处")
            if timeline is None:
                raise ContentError("Remotion 转场缺少最终素材时间线")
            clips = timeline["VideoTracks"][0]["VideoTrackClips"]
            if boundary >= len(clips):
                continue
            if not use_keywords and template.get("transition_mode") is not None:
                length_seconds = min(math.floor(length_seconds * fps + 0.5),
                    math.floor((clips[boundary - 1]["TimelineOut"] - clips[boundary - 1]["TimelineIn"]) * fps + 1e-8) // 2,
                    math.floor((clips[boundary]["TimelineOut"] - clips[boundary]["TimelineIn"]) * fps + 1e-8) // 2) / fps
                if length_seconds < 0.1:
                    continue
            start = max(0, clips[boundary - 1]["TimelineOut"] - length_seconds / 2)
        lines = line_count(schema) if is_text else 1
        # 双语字效（双语字幕）自己显示中英两种语言：一个实例里上栏中文、下栏同一句的英文，不按行分组也不要求单行。
        bilingual_text = is_text and is_bilingual(schema)
        # 英文标题和字幕固定单行：双栏字效作用到英文时只用它的上栏（内容只有一行，下栏没有文字不显示），
        # 中英双语因此不会出现中文两栏加英文两栏的四行；译文过长时排版预检缩到能单行显示的最大字号。
        single_row = language == "en" and target in {"title", "subtitle"}
        rows = 1 if single_row else content_line_count(schema) if bilingual_text else lines
        one_line = single_row
        # 字幕轨的文字换行时朝远离另一语言字幕的方向展开：英文向下，中文字幕在启用英文字幕时向上，两条字幕因此不会
        # 互相压住；没有启用英文字幕时中文保持原本的居中展开（上下同时长）。双语字效的两种语言在同一个字效里上下叠放，
        # 不需要朝任何方向展开。
        grow = None
        if rows == 1 and target == "subtitle" and not bilingual_text:
            grow = "down" if language == "en" else "up" if english_subtitle else None
        # 每项内容是 (各行文字, 各行关键词, 各行出现的秒数, 开始, 结束, 英文, 英文关键词)；单行只有一行，
        # 双语字效的英文是下栏。
        if target == "fixed":
            # 每次摆放只生成一个实例；所有行同步出现，不继承标题、切片或发布示例的关键词。
            track = EffectTrack(id=placement["id"], target="remotion", sprite_id=placement["sprite_id"],
                                start_mode=placement["start_mode"], start=start, duration=placement.get("duration"),
                                editor={"remotion": editor})
            applied = resolve_track(track, duration, fps)
            texts = editor.fixed_text.split("\n")
            contents = [(texts, [], [applied.start] * len(texts), applied.start, applied.end, editor.fixed_text_en or "", "")]
        elif target == "subtitle":
            # 多行字效把同一句里最多 rows 个连续切片合成一组：逐行出现，整组在最后一个切片结束时清空；英文固定单行，不分组。
            text_schema = schema.get("properties", {}).get(sprite.text_prop or "text", {})
            language_events = subtitle_events(segments, language) if spoken else []
            blocks = subtitle_blocks(segments, rows, text_schema.get("maxLength"), (LINE_START_MAX_FRAMES - 1) / fps, language=language) \
                if spoken and rows > 1 else [[event] for event in language_events]
            low, high = start, start + length_seconds
            contents = []
            if bilingual_text:
                # 按双语内容组数组织切片，每组原文、译文同时出现，区间仍按文字对象裁剪。
                try:
                    paired = bilingual_blocks(segments, rows, text_schema.get("maxLength"), english_max_length(schema),
                                              (LINE_START_MAX_FRAMES - 1) / fps) if spoken else []
                except ValueError as exc:
                    raise ContentError(str(exc)) from exc
                for block in paired:
                    shown = [(text, keyword, english, max(begin, low), min(end, high))
                             for text, keyword, english, _english_keyword, begin, end in block]
                    shown = [event for event in shown if min(duration, event[4]) > max(0, event[3])]
                    if shown:
                        contents.append(([item[0] for item in shown], [item[1] for item in shown], [item[3] for item in shown],
                                         shown[0][3], shown[-1][4], "\n".join(item[2] for item in shown), ""))
            else:
                for block in blocks:
                    # 新槽位只显示文字对象区间内的部分，区间外的切片（行）丢弃。
                    shown = [(text, keyword, max(begin, low), min(end, high)) for text, keyword, begin, end in block]
                    shown = [event for event in shown if min(duration, event[3]) > max(0, event[2])]
                    if shown:
                        contents.append(([item[0] for item in shown], [item[1] for item in shown], [item[2] for item in shown],
                                         shown[0][2], shown[-1][3], "", ""))
        elif target == "title":
            if not request.title or not request.title.strip() or start >= duration or length_seconds <= 0:
                continue
            # 多行字效按标题里的换行分行（空行忽略，多出的并入最后一行），所有行同时出现；没有换行时整段放在第一行，
            # 其余行没有文字、不显示。英文固定单行：换行按空格合并，整段显示在上栏。
            title = data.get("segmentation", {}).get("title_en") if language == "en" else request.title
            keyword = data.get("segmentation", {}).get("title_keyword_en", "") if language == "en" else title_keyword
            if language == "en" and not (title and title.strip()):
                raise ContentError("缺少英文标题译文")
            if bilingual_text:
                # 双语标题与翻译阶段共用分行和配对规则，历史快照在此复核。
                english = data.get("segmentation", {}).get("title_en")
                if not (english and english.strip()):
                    raise ContentError("缺少英文标题译文")
                texts, translations = bilingual_title_lines(title, english, rows)
                contents = [(texts, [keyword], [start] * len(texts), start, start + length_seconds,
                             "\n".join(translations), "")]
            else:
                parts = [part for part in title.split("\n") if part.strip()] if rows > 1 else []
                texts = parts[:rows - 1] + [" ".join(parts[rows - 1:])] if len(parts) > rows else parts or [title.replace("\n", " ") if single_row else title]
                contents = [(texts, [keyword], [start] * len(texts), start, start + length_seconds, "", "")]
        else:
            if sprite.kind == pb.SPRITE_KIND_TEXT or roles(schema)["text"]:
                raise ContentError("文字资产必须选择标题、字幕或 AI 气泡字，不能作为装饰渲染示例文案")
            contents = [([""], [""], [start], start, start + length_seconds, "", "")]
        for texts, keywords, starts, start, end, english, _english_keyword in contents:
            # 气泡已按输出帧裁剪，重新裁回秒数会丢失不足半帧的片尾。
            if target != "fixed":
                start, end = max(0, start), min(duration, end)
            if end <= start:
                continue
            first = min(frames - 1, to_frames(start, fps))
            last = min(frames, max(first + 1, to_frames(end, fps)))
            count = last - first
            # 多行字效的换行只用来分行：每一行自己的文字不能再含换行，否则会挤进下一行的样式里。
            text = "\n".join(item.replace("\n", " ") for item in texts) if rows > 1 else texts[0]
            # 逐行起点始终使用实际切片帧；固定时钟宿主在每帧统一映射，避免提前显示下一行。
            offsets = [min(count - 1, max(0, to_frames(item, fps) - first)) for item in starts]
            preview = sprite.canvas.preview_frames
            values = resolve_config(sprite, text, keywords, preview if fixed_clock else count,
                                    placement.get("text_prop", ""), placement.get("keywords_prop", ""), config=config,
                                    line_starts=offsets, english=english if bilingual_text else None) if is_text else config
            code = sprite.tsx_code
            if fixed_clock:
                if sprite.sprite_id not in timed_sources:
                    try:
                        timed_sources[sprite.sprite_id] = retime_source(sprite)
                    except RetimingError as exc:
                        raise ContentError(str(exc)) from exc
                code = timed_sources[sprite.sprite_id]
            # 装饰保留完整动画区间，由成片总长裁尾。字效按实际可见区间播放。
            length = count if is_text else max(1, to_frames(min(length_seconds, max_seconds), fps))
            # 资产与实际正文供渲染前的排版预检：正文可能写入多个参数路径，这里给出唯一的显示文字。
            # 多行字效在最后一行出现后才完整，排版预检只测量这之后的帧。
            instance = {"sprite_id": placement["sprite_id"], **({"text": text} if is_text else {}),
                              **({"reveal_frame": offsets[-1]} if is_text and rows > 1 else {}),
                              **({"one_line": True} if one_line else {}),
                              **({"grow": grow} if grow else {}),
                              "code": code, "config": values, "host": host, "start_frame": first,
                              "duration_frames": length, "width": sprite.canvas.width, "height": sprite.canvas.height}
            if layout and target == "subtitle" and intervals:
                point = layout.subtitle_en if language == "en" else layout.subtitle
                # 同屏沿用普通字效的内容框中心，框高与缩放不参与位置换算。
                moved = {**host, "transform": {**host["transform"], "x": point.x * sprite.canvas.width / 100,
                    "y": point.y * sprite.canvas.height / 100}}
                cuts = sorted({first, last, *(frame for interval in intervals for frame in interval if first < frame < last)})
                for a, b in zip(cuts, cuts[1:]):
                    # 可见区间与动画区间分开：跨布局的多行字幕保持原起点、长度和逐行时钟。
                    instances.append({**instance, "visible_start_frame": a, "visible_end_frame": b,
                                      "host": moved if any(left <= a < right for left, right in intervals) else host})
            else:
                instances.append(instance)
    if not instances:
        return None
    if duration > max_seconds:
        raise OverlayError("duration_too_long", f"成片时长超过 Remotion 上限 {max_seconds:g} 秒")
    return Overlay(width, height, fps, frames, instances)


def render_inputs(overlay: Overlay) -> dict:
    """快照实际渲染参数、文字和时序；源码按指纹收集一次，实例只保留对应指纹。"""
    return {"width": overlay.width, "height": overlay.height, "fps": overlay.fps, "frames": overlay.frames,
            "sources": {hashlib.sha256(item["code"].encode()).hexdigest(): item["code"] for item in overlay.instances},
            "instances": [{**{key: value for key, value in item.items() if key != "code"},
                           "code_sha256": hashlib.sha256(item["code"].encode()).hexdigest()} for item in overlay.instances]}


async def render(task_id: str, data: dict, timeout: float, *, timeline: dict | None = None, log=None) -> dict | None:
    """在共享名额内渲染 IMS 叠加层；全部所需文件上传并验证后才返回可恢复结果。"""
    if not data.get("remotion", {}).get("placements"):
        if log:
            await log("step_skipped", step="remotion_plan", output={"reason": "模板没有 Remotion 摆放"})
        return None
    try:
        service = await sprite_runtime()
        work = service.store.root / "composition-overlays" / task_id
        started = perf_counter()
        step = "remotion_plan"
        # 计划与打包失败同样私有保存根因：公开错误只有固定摘要，打包器输出可能含资产源码。
        try:
            await asyncio.to_thread(shutil.rmtree, work, True)
            if log:
                await log("step_started", step=step, input={"revision": data["remotion"].get("revision"),
                    "placements": data["remotion"]["placements"], "timeline": timeline,
                    "sources": {asset["code_sha256"]: asset["tsx_code"] for asset in data["remotion"]["assets"].values()}})
            overlay = await measured(work, "plan", asyncio.to_thread(plan, data, service.settings.overlay_max_seconds, timeline=timeline, transition_seed=task_id))
            if overlay is None:
                if log:
                    await log("step_skipped", step=step, output={"reason": "没有适用于本次成片的可见实例"})
                return None
            if log:
                await log("step_finished", step=step, output=render_inputs(overlay))
            if environment_problem(service.settings, overlay):
                raise OverlayError("render_environment_unavailable", "Remotion 渲染环境不可用")
            publications = {key: ParseDict(value, pb.PublishedSprite()) for key, value in data["remotion"]["assets"].items()}
            waiting = perf_counter()
            # 双 NVENC 分块同时输出颜色和遮罩，单文件回退沿用已领取的 IMS 名额。
            requested = min(2, service.settings.overlay_chunk_concurrency, len(overlay_ranges(overlay, service.settings)))
            async with service.overlays.slot, service.overlays.capacity.claim(requested, service.settings.overlay_frame_concurrency) as grant:
                await asyncio.to_thread(record_performance, work, slot_wait_ms=max(0, (perf_counter() - waiting) * 1000 - grant.wait_ms),
                                        resource_wait_ms=grant.wait_ms, granted_chunks=grant.chunks, reserved_memory_mb=grant.reserved_memory_mb)
                # 与叠加渲染相同：放不下的标题、字幕缩小字号，缩到最小仍放不下以 remotion_text_too_long 失败。
                step = "remotion_text_fit"
                if log:
                    await log("step_started", step=step, input=render_inputs(overlay))
                measurements = await measured(work, "text_fit", fit_texts(service.harness.renderer, overlay, publications, work / "fit"))
                if log:
                    await log("step_finished", step=step, output={"measurements": measurements, "render_input": render_inputs(overlay)})
                step = "remotion_video"
                if log:
                    await log("step_started", step=step, input={**render_inputs(overlay), "chunks": grant.chunks, "pages": grant.pages})
                output, mask = await render_ims_overlay(service.harness.renderer, overlay, work, chunk_concurrency=grant.chunks,
                                                        frame_concurrency=grant.pages, log=log)
                if log:
                    rendered = {"filename": output.name, "bytes": output.stat().st_size, "frames": overlay.frames}
                    if mask is not None:
                        rendered.update(mask_filename=mask.name, mask_bytes=mask.stat().st_size)
                    await log("step_finished", step=step, output=rendered)
            # 文件必须存活到上传线程收尾；取消任务不保存迟到结果。
            uploading = perf_counter()
            step = "remotion_upload"
            prefix = f"{object_prefix(data)}/{task_id}"
            if mask is None:
                files = [(output, f"{prefix}/overlay.webm", "video/webm")]
            else:
                files = [(output, f"{prefix}/color.mp4", "video/mp4"), (mask, f"{prefix}/mask.mp4", "video/mp4")]
            if log:
                targets = {"filename": output.name, "object_key": files[0][1]}
                if mask is not None:
                    targets.update(mask_filename=mask.name, mask_object_key=files[1][1])
                await log("step_started", step=step, input=targets)
            upload = asyncio.create_task(asyncio.to_thread(upload_public, files, ZosSettings(), timeout))
            try:
                urls = await asyncio.shield(upload)
                media = {"video_url": urls[0]}
                if mask is not None:
                    media["mask_video_url"] = urls[1]
                if log:
                    await log("step_finished", step=step, output={**media, "content_type": files[0][2]})
            finally:
                await asyncio.gather(upload, return_exceptions=True)
                await asyncio.to_thread(record_performance, work, upload_ms=(perf_counter() - uploading) * 1000)
            return {**media, "duration": data["duration_ms"] / 1000,
                    "width": overlay.width, "height": overlay.height, "fps": overlay.fps, "frames": overlay.frames}
        except Exception as exc:
            try:
                await asyncio.to_thread(preserve_failure, work, exc)
            except OSError as diagnostic_error:
                logger.error("合成任务 %s 私有渲染诊断保存失败：%s", task_id, type(diagnostic_error).__name__)
            if log:
                await log("step_failed", step=step, reason="Remotion 子步骤失败", code=getattr(exc, "code", "remotion_render_failed"),
                          **({"detail_log_path": exc.detail_log_path} if getattr(exc, "detail_log_path", None) else {}))
            raise
        finally:
            performance = await asyncio.to_thread(record_performance, work, total_ms=(perf_counter() - started) * 1000)
            logger.info("Remotion performance task_id=%s %s", task_id, json.dumps(performance, ensure_ascii=False))
            await asyncio.to_thread(shutil.rmtree, work, True)
    except ContentError as exc:
        raise CompositionError("remotion_asset_not_adapted", str(exc), "assembling") from exc
    except RenderCapacityTimeout as exc:
        raise CompositionError("remotion_resource_unavailable", str(exc), "assembling") from exc
    except OverlayError as exc:
        raise CompositionError("remotion_" + exc.code, exc.message, "assembling") from exc
    except Exception as exc:
        raise CompositionError("remotion_render_failed", "Remotion 字效渲染或上传失败", "assembling") from exc


def append_track(timeline: dict, result: dict | None, output: dict) -> None:
    """在最后视频轨从零秒叠加已验证的颜色与遮罩或历史透明 WebM；IMS 文字位于其上层。"""
    if result:
        timeline["VideoTracks"].append({"VideoTrackClips": [{
            "Type": "Video", "MediaURL": result["video_url"], "In": 0, "Out": result["duration"],
            **({"MaskVideoUrl": result["mask_video_url"]} if "mask_video_url" in result else {}),
            "TimelineIn": 0, "TimelineOut": result["duration"], "Width": output["width"],
            "Height": output["height"], "AdaptMode": "Cover",
        }]})
