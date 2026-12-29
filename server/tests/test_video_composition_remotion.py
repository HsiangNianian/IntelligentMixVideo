"""业务 Remotion 适配回归：翻译、参数、字幕区间、快照恢复与 IMS 轨道；云端与模型边界隔离。

执行 uv run --locked --project server pytest server/tests/test_video_composition_remotion.py -v。
"""
import asyncio
from copy import deepcopy
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import subprocess
from types import SimpleNamespace
from uuid import uuid4

import pytest
from generated.imv.sprite.v1 import sprite_pb2 as pb
from google.protobuf.json_format import MessageToDict

from server.video_composition.remotion_content import ContentError, dynamic_duration, resolve_config, roles
from server.remotion_templates.retiming import RetimingError, retime_source
from server.remotion_templates.overlay_render import Overlay, OverlayError
from server.remotion_templates.settings import Settings
from server.remotion_templates import render_resources
from server.remotion_templates.render_resources import RenderCapacity
from server.video_composition import execution_log, remotion, service, store
from server.video_composition.errors import CompositionError
from server.video_composition.schema import CompositionRequest


@pytest.fixture(autouse=True)
def resource_capacity(monkeypatch):
    """业务离线回归使用确定的资源余量；不依赖开发机的负载。"""
    monkeypatch.setattr(render_resources, "renderer_cpus", lambda reserve: list(range(8)))
    monkeypatch.setattr(render_resources, "memory_headroom", lambda reserve: (48 - 64 * reserve / 100) * 1024**3)


CODE = 'import React from "react"; export default function Sprite(p: any) { return <div>{p.layer.text}</div>; }'
SCHEMA = {"type": "object", "x-imv-dynamic-duration": True, "properties": {
    "layer": {"type": "object", "properties": {
        "text": {"type": "string", "x-imv-role": "text"},
        "ranges": {"type": "array", "x-imv-role": "keywords", "items": {"type": "array", "items": {"type": "integer"}}},
        "frames": {"type": "integer", "x-imv-role": "duration", "minimum": 1},
        "color": {"type": "string"}}, "additionalProperties": False}}, "additionalProperties": False}
DEFAULTS = {"layer": {"text": "旧例字", "ranges": [[0, 3]], "frames": 90, "color": "#ffffff"}}


def asset():
    """一份独立发布数据；默认文案和关键词不能进入最终业务配置。"""
    return pb.PublishedSprite(sprite_id=str(uuid4()), kind=pb.SPRITE_KIND_TEXT, tsx_code=CODE,
        code_sha256=hashlib.sha256(CODE.encode()).hexdigest(), config_schema_json=json.dumps(SCHEMA),
        default_config_json=json.dumps(DEFAULTS), canvas=pb.SpriteCanvas(width=180, height=320, fps=30, preview_frames=90))


def case(composition_case, target="subtitle"):
    """用真实合成请求构建私有资产快照；字幕与标题均来自切片结果。"""
    sprite = asset()
    placement = {"id": "text", "sprite_id": sprite.sprite_id, "start": 1, "duration": 2, "editor": {"business_target": target} if target else {}}
    return {"request": composition_case["request"], "duration_ms": 8000,
            "output": {"width": 1080, "height": 1920, "fps": 30},
            "segmentation": {"segments": composition_case["segments"], "title_keyword": "业务"},
            "remotion": {"revision": 1, "placements": [placement],
                         "assets": {sprite.sprite_id: MessageToDict(sprite, preserving_proto_field_name=True)}}}


@pytest.mark.anyio
@pytest.mark.parametrize("failure", ["timeline", "runtime"])
async def test_sources_are_logged_before_timeline_or_renderer_initialization_failure(
    composition_case, composition_runtime, composition_logs, monkeypatch, failure,
):
    """组装或渲染器初始化提前失败时，Remotion 仍有原始源码，timeline 不重复保存源码。"""
    data = case(composition_case)
    store.initialize_schema()
    record = store.create(data["request"], composition_runtime.settings.output())
    record = store.advance(record, "assembling", template=composition_case["template"],
                           duration_ms=data["duration_ms"], avatar_duration_ms=data["duration_ms"],
                           segmentation=data["segmentation"], matches=composition_case["matches"], remotion=data["remotion"])

    def fail_timeline(**inputs):
        """使用真实组装调用入口，模拟尚未进入 Remotion 时失败。"""
        raise RuntimeError("timeline failed before remotion")

    async def fail_runtime():
        """只拦截渲染服务初始化，确保失败发生在真实 render 的计划日志之前。"""
        raise RuntimeError("renderer initialization failed")

    if failure == "timeline":
        monkeypatch.setattr(service, "build_timeline", fail_timeline)
    monkeypatch.setattr(remotion, "sprite_runtime", fail_runtime)
    with pytest.raises(RuntimeError if failure == "timeline" else CompositionError) as caught:
        await service.Job(composition_runtime, record, composition_runtime.settings).assemble()
    if failure == "runtime":
        assert str(caught.value.__cause__) == "renderer initialization failed"
    columns = execution_log.expand_columns(composition_logs(record["task_id"], raw=True)[0])
    sources = {hashlib.sha256(CODE.encode()).hexdigest(): CODE}
    assert any(item["data"].get("sources") == sources for item in columns["remotion"]["input"])
    assert json.dumps(CODE) not in json.dumps(columns["timeline"])
    assert not any(item["action"] == "remotion_plan.step_started" for item in columns["remotion"]["execute_log"])


@pytest.mark.parametrize("role", ["title", "subtitle"])
def test_bilingual_shared_sprite_has_independent_content_and_timing(composition_case, role):
    """同一 Sprite 的中英文摆放分别注入译文，按各自语言替换 IMS；停用后不产生英文实例。"""
    from server.video_composition.timeline import build_timeline
    from .conftest import remotion_track

    data = case(composition_case, role)
    data["template"] = deepcopy(composition_case["template"])
    source = next(track for track in data["template"]["tracks"] if track["target"] == role)
    english = {**deepcopy(source), "id": f"{role}-en", "language": "en"}
    placement = data["remotion"]["placements"][0]
    placement.update(text_target=role)
    data["template"]["tracks"].append(english)
    for language, track_id in (("zh", "effect-zh"), ("en", "effect-en")):
        data["template"]["tracks"].append(remotion_track(track_id, sprite_id=placement["sprite_id"], text_target=role, language=language))
    data["remotion"]["placements"].append({**deepcopy(placement), "id": "text-en", "language": "en"})
    data["segmentation"].update(title_en="Business, title!", title_keyword_en="Business")
    for item, text in zip(data["segmentation"]["segments"], ["Don't stop!", "Keep going."]):
        item.update(text_en=text, keyword_en="")
    overlay = remotion.plan(data, 120)
    texts = [item["config"]["layer"]["text"] for item in overlay.instances]
    assert texts == ([data["request"]["title"], "Business, title!"] if role == "title" else ["甲乙丙丁", "戊己庚辛", "Don't stop", "Keep going"])
    # 英文标题、字幕的字效按单行设计（排版预检据此缩到一行），中文只要求放得下；字幕轨换行时朝远离另一语言的方向展开，
    # 英文向下、中文向上，标题不要求方向。
    assert [item.get("one_line", False) for item in overlay.instances] == ([False, True] if role == "title" else [False, False, True, True])
    assert [item.get("grow") for item in overlay.instances] == ([None, None] if role == "title" else ["up", "up", "down", "down"])
    half = len(overlay.instances) // 2
    assert [(item["start_frame"], item["duration_frames"]) for item in overlay.instances[:half]] == [(item["start_frame"], item["duration_frames"]) for item in overlay.instances[half:]]
    timeline, _ = build_timeline(**{**composition_case, "template": data["template"], "segments": data["segmentation"]["segments"]}, title_en="Business, title!")
    ims_texts = [clip["Content"] for row in timeline["SubtitleTracks"] for clip in row["SubtitleTrackClips"]]
    assert not set(texts) & set(ims_texts)
    english["enabled"] = False
    disabled = remotion.plan(data, 120)
    assert len(disabled.instances) == half
    # 没有启用英文字幕时中文字幕不再朝上展开，保持原本的居中展开。
    assert all("grow" not in item for item in disabled.instances)


@pytest.mark.parametrize("renderer", ["ims", "remotion"])
@pytest.mark.parametrize("content,keyword,expected,clean_keyword", [
    ('  "Don\'t stop!"\nPay 3.14?  ', "Don't", "Don't stop\nPay 3.14?", "Don't"),
    ("O’Reilly isn’t late.", "O’Reilly", "O’Reilly isn’t late", "O’Reilly"),
    ("Paid 3.14. Why？", "3.14.", "Paid 3.14 Why？", "3.14"),
    ("，。!\"'…", "…", "", ""),
])
def test_english_subtitle_punctuation_and_keywords_are_cleaned_at_rendering(
    composition_case, renderer, content, keyword, expected, clean_keyword,
):
    """两种渲染器的英文字幕共用清洗规则；关键词同步、空文字跳过，原始快照不变。"""
    from server.video_composition.timeline import build_timeline

    role = "subtitle"
    data = case(composition_case, role)
    data["template"] = deepcopy(composition_case["template"])
    source = next(track for track in data["template"]["tracks"] if track["target"] == role)
    english = {**deepcopy(source), "id": f"{role}-en", "language": "en"}
    english["editor"][f"{role}KeywordBold"] = True
    data["template"]["tracks"].append(english)
    data["segmentation"].update(title_en=content, title_keyword_en=keyword)
    data["segmentation"]["segments"] = data["segmentation"]["segments"][:1]
    data["segmentation"]["segments"][0].update(text_en=content, keyword_en=keyword)
    data["remotion"]["placements"][0].update(text_target=role, language="en")
    original = deepcopy(data)
    if renderer == "ims":
        timeline, _ = build_timeline(
            **{**composition_case, "template": data["template"], "segments": data["segmentation"]["segments"],
               "matches": composition_case["matches"][:1]},
            title_en=content, title_keyword_en=keyword,
        )
        texts = [clip["Content"] for row in timeline["SubtitleTracks"] for clip in row["SubtitleTrackClips"]
                 if clip.get("AdaptMode") == "AutoScale"]
        styled = expected.replace(clean_keyword, r"{\b1}" + clean_keyword + r"{\b0}", 1) if clean_keyword else expected
        assert texts == ([styled] if expected else [])
    else:
        overlay = remotion.plan(data, 120)
        if expected:
            layer = overlay.instances[0]["config"]["layer"]
            assert layer["text"] == expected
            start = expected.index(clean_keyword)
            assert layer["ranges"] == [[start, start + len(clean_keyword)]]
        else:
            assert overlay is None
    assert data == original


@pytest.mark.anyio
async def test_disabled_english_does_not_read_sprite_or_require_renderer(composition_case, monkeypatch):
    """停用英文的模板配置仍存在，但合成快照、环境检查与恢复计划都不读取其资产。"""
    from server.template.schema import Template
    from .conftest import remotion_track

    data = case(composition_case, "title")
    template = deepcopy(composition_case["template"])
    chinese = next(track for track in template["tracks"] if track["target"] == "title")
    template["tracks"].extend([{**deepcopy(chinese), "id": "title-en", "language": "en", "enabled": False},
                               remotion_track(text_target="title", language="en")])
    monkeypatch.setattr(remotion.sprites, "get", lambda *_: pytest.fail("不应读取停用英文资产"))
    monkeypatch.setattr(remotion, "sprite_runtime", lambda: pytest.fail("不应检查停用英文的渲染环境"))
    snapshot = await remotion.snapshot(Template.model_validate(template))
    assert snapshot["placements"] == [] and snapshot["assets"] == {}
    data["template"] = template
    data["remotion"]["placements"][0].update(text_target="title", language="en")
    data["remotion"]["assets"] = {}  # 恢复时也不能读取停用绑定。
    await remotion.require_environment(data)
    assert remotion.plan(data, 120) is None


@pytest.mark.parametrize("text,keyword,expected", [("😀今天今天", "今天", [[1, 3]]), ("问？你好", "不存在", []), ("空词", "", [])])
def test_resolve_replaces_sample_and_uses_first_codepoint_range(text, keyword, expected):
    """首次关键词使用码点区间；空或未命中清除旧高亮，保留样式且不修改发布值。"""
    sprite = asset()
    original = sprite.SerializeToString()
    result = resolve_config(sprite, text, keyword, 1)
    assert result == {"layer": {"text": text, "ranges": expected, "frames": 1, "color": "#ffffff"}}
    assert sprite.SerializeToString() == original


@pytest.mark.parametrize("role", [True, [], {}, "typo"])
def test_bad_role_is_a_content_error(role):
    """无效角色声明得到业务错误，而非无法解释的类型异常。"""
    with pytest.raises(ContentError):
        roles({"properties": {"text": {"type": "string", "x-imv-role": role}}})


def test_explicit_legacy_mapping_clears_all_declared_sample_fields():
    """补充一个旧字段映射不会漏掉已声明的其他正文实例。"""
    sprite = asset()
    schema = deepcopy(SCHEMA)
    schema["properties"]["old"] = {"type": "string"}
    sprite.config_schema_json = json.dumps(schema)
    sprite.default_config_json = json.dumps({**DEFAULTS, "old": "旧文案"})
    result = resolve_config(sprite, "新的业务", "业务", 15, "old")
    assert result["old"] == result["layer"]["text"] == "新的业务"


@pytest.mark.parametrize("dynamic", [None, False])
def test_fixed_time_uses_host_clock_instead_of_requiring_custom_schema(dynamic):
    """缺少动态声明或明确固定的资产仍可注入正文，实际时长交给合成宿主。"""
    sprite = asset()
    schema = deepcopy(SCHEMA)
    schema.pop("x-imv-dynamic-duration")
    schema["properties"]["layer"]["properties"]["frames"].pop("x-imv-role")
    if dynamic is not None:
        schema["x-imv-dynamic-duration"] = dynamic
    sprite.config_schema_json = json.dumps(schema)
    assert not dynamic_duration(schema)
    assert resolve_config(sprite, "新文案", "", 3)["layer"]["text"] == "新文案"


def test_invalid_dynamic_declaration_is_still_rejected():
    """移除额外准入要求不能放行损坏的显式声明。"""
    with pytest.raises(ContentError, match="布尔值"):
        dynamic_duration({"x-imv-dynamic-duration": "yes"})


@pytest.mark.parametrize("nested", [False, True])
def test_dotted_duration_roles_keep_the_composition_clock(nested):
    """字面键中的点不构成业务路径，时钟判定和实际参数注入保持同一规则。"""
    sprite = asset()
    schema = deepcopy(SCHEMA)
    schema.pop("x-imv-dynamic-duration")
    schema["properties"]["layer"]["properties"]["frames"].pop("x-imv-role")
    field = {"type": "integer", "x-imv-role": "duration"}
    schema["properties"]["timing.frames"] = {"type": "object", "properties": {"length": field}} if nested else field
    value = {"length": 90} if nested else 90
    sprite.config_schema_json = json.dumps(schema)
    sprite.default_config_json = json.dumps({**DEFAULTS, "timing.frames": value})
    assert roles(schema)["duration"] == []
    assert not dynamic_duration(schema)
    assert resolve_config(sprite, "新文案", "", 6)["timing.frames"] == value


@pytest.mark.parametrize("present,required", [(False, False), (True, False), (False, True)])
def test_composition_duration_roles_preserve_optional_objects(present, required):
    """未启用的可选对象保持缺省，存在时注入；缺失必填对象仍拒绝，默认值不变。"""
    sprite = asset()
    schema = deepcopy(SCHEMA)
    schema["properties"]["timing"] = {"type": "object", "properties": {
        "frames": {"type": "integer", "x-imv-role": "duration", "minimum": 1}}}
    if required:
        schema["required"] = ["timing"]
    sprite.config_schema_json = json.dumps(schema)
    sprite.default_config_json = json.dumps({**DEFAULTS, **({"timing": {}} if present else {})})
    original = sprite.SerializeToString()
    if required and not present:
        with pytest.raises(ContentError):
            resolve_config(sprite, "新文案", "", 6)
    else:
        result = resolve_config(sprite, "新文案", "", 6)
        assert result.get("timing") == ({"frames": 6} if present else None)
    assert sprite.SerializeToString() == original


def test_plan_uses_absolute_asr_gaps_and_full_audio(composition_case):
    """相同资产的多句字幕独立注入；片头、片中和片尾静音仍属于整段输出。"""
    data = case(composition_case)
    original = deepcopy(data)
    result = remotion.plan(data, 120)
    assert (result.width, result.height, result.fps, result.frames) == (1080, 1920, 30, 240)
    assert [(item["start_frame"], item["duration_frames"]) for item in result.instances] == [(30, 60), (120, 60)]
    assert [item["config"]["layer"]["text"] for item in result.instances] == ["甲乙丙丁", "戊己庚辛"]
    assert [item["config"]["layer"]["ranges"] for item in result.instances] == [[[0, 2]], []]
    assert data == original


def test_plan_handles_legacy_parts_and_very_short_subtitle(composition_case):
    """旧二级短句只首段继承词；末尾不足一帧的字幕只占一帧，不延伸成片。"""
    data = case(composition_case)
    data["segmentation"]["segments"] = [{"segment_id": 1, "text": "甲甲", "keyword": "甲", "start_time": 7.97, "end_time": 8,
        "level": 1, "group_id": [1, 1], "subtitle_parts": [
            {"text": "甲", "start_time": 7.97, "end_time": 7.985}, {"text": "甲", "start_time": 7.985, "end_time": 8}]}]
    result = remotion.plan(data, 120)
    assert all(item["duration_frames"] == 1 and item["start_frame"] == 239 for item in result.instances)
    assert [item["config"]["layer"]["ranges"] for item in result.instances] == [[[0, 1]], []]


@pytest.mark.parametrize("silent", [False, True])
def test_title_uses_template_interval_and_actual_keyword(composition_case, silent):
    """所有模式的标题时间由模板控制，不复用模板示例关键词。"""
    data = case(composition_case, "title")
    if silent:
        data["request"] = {**data["request"], "audioUrl": None, "videoUrl": None, "processRules": {"videoDuration": 8},
                           "materials": [{"fileUrl": "https://media.test/a.jpg", "type": "image"}]}
    result = remotion.plan(data, 120)
    item, = result.instances
    assert (item["start_frame"], item["duration_frames"]) == (30, 60)
    assert item["config"]["layer"]["text"] == data["request"]["title"]
    assert item["config"]["layer"]["ranges"] == [[0, 2]]


@pytest.mark.parametrize("role", ["title", "subtitle"])
def test_upstream_text_slot_follows_its_text_rule_over_legacy_binding(composition_case, role):
    """新文字槽位优先于旧用途，并按本单文字规则重算区间，不沿用预览摆放秒数。"""
    data = case(composition_case, "subtitle" if role == "title" else "title")
    data["template"] = deepcopy(composition_case["template"])
    placement = data["remotion"]["placements"][0]
    placement.update(text_target=role, start=7, duration=0.5)
    if role == "title":
        track = next(item for item in data["template"]["tracks"] if item["target"] == role)
        track.update(start_mode="percent", start=50, duration=2)
    result = remotion.plan(data, 120)
    assert [(item["start_frame"], item["duration_frames"]) for item in result.instances] == (
        [(120, 60)] if role == "title" else [(30, 60), (120, 60)])
    assert result.instances[0]["config"]["layer"]["text"] == (
        data["request"]["title"] if role == "title" else "甲乙丙丁")


@pytest.mark.parametrize("silent", [False, True])
def test_upstream_title_slot_skips_empty_business_title(composition_case, silent):
    """有声或无声的空业务标题都不借用字效预览文案；无字幕时也不触发 IMS 动画校验。"""
    data = case(composition_case)
    data["template"] = composition_case["template"]
    data["remotion"]["placements"][0].update(text_target="title")
    data["request"]["title"] = ""
    if silent:
        data["request"] = {**data["request"], "audioUrl": None, "videoUrl": None,
                           "processRules": {"videoDuration": 8},
                           "materials": [{"fileUrl": "https://media.test/a.jpg", "type": "image"}]}
    assert remotion.plan(data, 120) is None


@pytest.mark.parametrize("kind", [pb.SPRITE_KIND_FILTER_OVERLAY, pb.SPRITE_KIND_VIDEO_OVERLAY,
                                  pb.SPRITE_KIND_TRANSITION_OVERLAY])
def test_upstream_visual_slots_render_without_business_target(composition_case, kind):
    """视觉资产由发布分类识别；绑定转场只围绕指定的真实素材交界处播放。"""
    data = case(composition_case, None)
    sprite = asset()
    sprite.kind = kind
    sprite.config_schema_json = '{"type":"object","properties":{}}'
    sprite.default_config_json = '{}'
    data["remotion"]["assets"] = {sprite.sprite_id: MessageToDict(sprite, preserving_proto_field_name=True)}
    placement = data["remotion"]["placements"][0]
    placement["sprite_id"] = sprite.sprite_id
    timeline = {"VideoTracks": [{"VideoTrackClips": [
        {"TimelineIn": 0, "TimelineOut": 1}, {"TimelineIn": 1, "TimelineOut": 3},
        {"TimelineIn": 3, "TimelineOut": 8}]}]}
    if kind == pb.SPRITE_KIND_TRANSITION_OVERLAY:
        placement.update(start=6, transition_boundary=2)
    result = remotion.plan(data, 120, timeline=timeline)
    item, = result.instances
    assert (item["start_frame"], item["duration_frames"]) == (
        (60, 60) if kind == pb.SPRITE_KIND_TRANSITION_OVERLAY else (30, 60))
    if kind == pb.SPRITE_KIND_TRANSITION_OVERLAY:
        with pytest.raises(ContentError, match="最终素材时间线"):
            remotion.plan(data, 120)
        timeline["VideoTracks"][0]["VideoTrackClips"].pop()
        assert remotion.plan(data, 120, timeline=timeline) is None


@pytest.mark.parametrize("mode", ["sequence", "random"])
@pytest.mark.parametrize("duration", [0.6, None])
def test_transition_list_uses_the_same_selection_for_remotion(composition_case, mode, duration):
    """混合列表只在选中 Remotion 的连接处生成实例，并保留自身时长。"""
    from server.template.transitions import select_transitions

    data = case(composition_case, None)
    sprite = asset()
    sprite.kind = pb.SPRITE_KIND_TRANSITION_OVERLAY
    sprite.canvas.preview_frames = 18
    sprite.config_schema_json = '{"type":"object","properties":{}}'
    sprite.default_config_json = '{}'
    data["remotion"]["assets"] = {sprite.sprite_id: MessageToDict(sprite, preserving_proto_field_name=True)}
    placement = data["remotion"]["placements"][0]
    placement.update(sprite_id=sprite.sprite_id, transition_boundary=2, duration=duration)
    candidates = [{"id": "ims", "target": "transition", "transition_boundary": 1},
                  {"id": placement["id"], "target": "remotion", "transition_boundary": 2}]
    data["template"] = {"transition_mode": mode, "transition_duration_seconds": 0.2, "tracks": candidates}
    clips = [{"TimelineIn": index * 1.6, "TimelineOut": (index + 1) * 1.6} for index in range(5)]
    timeline = {"VideoTracks": [{"VideoTrackClips": clips}]}
    original = deepcopy(data)
    overlay = remotion.plan(data, 120, timeline=timeline, transition_seed="mixed-task")
    selected = select_transitions(candidates, 4, mode, "mixed-task")
    boundaries = [boundary for item, boundary in selected if item["target"] == "remotion"]
    assert overlay is not None
    assert [item["start_frame"] for item in overlay.instances] == [round((boundary * 1.6 - 0.3) * 30) for boundary in boundaries]
    assert all(item["duration_frames"] == 18 for item in overlay.instances)
    assert data == original
    data["template"]["transition_enabled"] = False
    assert remotion.plan(data, 120, timeline=timeline, transition_seed="mixed-task") is None
    assert asyncio.run(remotion.require_environment(data)) is None
    data["template"]["transition_enabled"] = True
    data["remotion"]["placements"].append({**placement, "id": "decoration", "transition_boundary": None, "order": 1, "start": 0, "duration": 0.2})
    layered = remotion.plan(data, 120, timeline=timeline, transition_seed="mixed-task")
    assert [item["start_frame"] for item in layered.instances] == [item["start_frame"] for item in overlay.instances] + [0]
    data["template"]["transition_enabled"] = False
    disabled = remotion.plan(data, 120, timeline=timeline, transition_seed="mixed-task")
    assert len(disabled.instances) == 1
    assert disabled.instances[0]["start_frame"] == 0
    data["template"]["transition_enabled"] = True
    assert remotion.plan(data, 120, timeline=timeline, transition_seed="mixed-task").instances == layered.instances


def test_segmented_without_title_skips_english_title_effect(composition_case):
    """TC 未传标题时，英文标题字效无译文也应跳过，其余字幕照常渲染。"""
    data = case(composition_case)
    data["request"] = {"compositionMode": "segmented", "styleId": data["request"]["styleId"],
                       "text": data["request"]["text"]}
    data["template"] = composition_case["template"]
    title = next(track for track in data["template"]["tracks"] if track["target"] == "title")
    data["template"]["tracks"].append({**title, "id": "title-en", "language": "en"})
    placements = data["remotion"]["placements"]
    placements.insert(0, {**placements[0], "id": "effect-en", "language": "en", "text_target": "title", "editor": {}})
    overlay = remotion.plan(data, 120)
    assert [item["config"]["layer"]["text"] for item in overlay.instances] == ["甲乙丙丁", "戊己庚辛"]


def test_no_content_and_historical_task_skip_rendering(composition_case):
    """空标题、无字幕和旧任务均不回退示例，且不读取最新绑定。"""
    data = case(composition_case, "title")
    data["request"]["title"] = ""
    assert remotion.plan(data, 120) is None
    data.pop("remotion")
    assert remotion.plan(data, 120) is None
    assert asyncio.run(remotion.render("unused", data, 10)) is None


def test_limit_and_integrity_fail_closed(composition_case):
    """有效字效的整段时长超过默认 300 秒不截断；源码指纹变化不允许渲染。"""
    max_seconds = Settings(_env_file=None).overlay_max_seconds
    data = case(composition_case)
    data["duration_ms"] = 300001
    with pytest.raises(OverlayError, match="300"):
        remotion.plan(data, max_seconds)
    data["duration_ms"] = 8000
    next(iter(data["remotion"]["assets"].values()))["tsx_code"] += "// changed"
    with pytest.raises(ContentError, match="校验"):
        remotion.plan(data, max_seconds)


def test_unclassified_or_text_decoration_refused(composition_case):
    """已有未分类绑定必须显式适配；文字资产不能通过装饰用途带入示例。"""
    for target in (None, "decoration"):
        with pytest.raises(ContentError):
            remotion.plan(case(composition_case, target), 120)


@pytest.mark.anyio
@pytest.mark.parametrize("duration, frames, cpus, pages, chunk_limit, paired", [
    (8, 240, 1, 1, 6, False), (121, 3630, 3, 3, 6, False),
    (300, 9000, 24, 4, 6, True), (32, 960, 16, 4, 1, True),
])
@pytest.mark.parametrize("playground", [False, True])
async def test_render_uses_shared_slot_and_persists_public_video(composition_case, monkeypatch, tmp_path, caplog, duration, frames, cpus, pages, chunk_limit, paired, playground):
    """两类任务按 CPU 与配置申请至多两块，上传整段 WebM 或一对 MP4 后返回可恢复结果。"""
    settings = Settings(_env_file=None, overlay_chunk_concurrency=chunk_limit)
    monkeypatch.setattr(render_resources, "renderer_cpus", lambda reserve: list(range(cpus)))
    slot = asyncio.Semaphore(1)
    runtime = SimpleNamespace(settings=settings, store=SimpleNamespace(root=tmp_path),
                              overlays=SimpleNamespace(slot=slot, capacity=RenderCapacity(settings)), harness=SimpleNamespace(renderer="renderer"))
    # 名额已取得后模拟两秒资源等待，确保诊断不会把它再次算进 slot_wait_ms。
    from contextlib import asynccontextmanager
    clock = [0.0]
    claim = runtime.overlays.capacity.claim
    @asynccontextmanager
    async def delayed_claim(requested, configured_pages):
        """按实际片长并遵守单视频配置，资源充足时 IMS 也只申请两块。"""
        assert requested == min(2, chunk_limit, (frames + 449) // 450)
        async with claim(requested, configured_pages) as grant:
            clock[0] += 2
            yield render_resources.RenderGrant(grant.chunks, grant.pages, 2000, grant.reserved_memory_mb)
    monkeypatch.setattr(runtime.overlays.capacity, "claim", delayed_claim)
    monkeypatch.setattr(remotion, "perf_counter", lambda: clock[0])
    async def get_runtime():
        """提供唯一运行时，与独立预览渲染共用名额。"""
        return runtime
    async def render(renderer, overlay, work, *, chunk_concurrency, frame_concurrency, log):
        """捕获渲染时名额状态与音频全长。"""
        assert slot.locked() and overlay.frames == frames
        assert frame_concurrency == pages
        assert chunk_concurrency == min(2, chunk_limit, cpus // pages, (frames + 449) // 450)
        assert runtime.overlays.capacity.chunks == chunk_concurrency
        work.mkdir(parents=True, exist_ok=True)
        output = work / ("color.mp4" if paired else "overlay.webm")
        output.write_bytes(b"video")
        if paired:
            mask = work / "mask.mp4"
            mask.write_bytes(b"alpha")
            return output, mask
        return output, None
    def upload(files, config, timeout):
        """只有实际输出文件进入公共存储，并使用任务固定对象 key。"""
        prefix = "imv/playground" if playground else "imv/video_composition"
        expected = [(b"video", "color.mp4", "video/mp4"), (b"alpha", "mask.mp4", "video/mp4")] if paired else [(b"video", "overlay.webm", "video/webm")]
        assert [(path.read_bytes(), key, mime) for path, key, mime in files] == [(body, f"{prefix}/task/{name}", mime) for body, name, mime in expected]
        assert not slot.locked()
        return [f"https://zos.test/{name}" for _, name, _ in expected]
    monkeypatch.setattr(remotion, "sprite_runtime", get_runtime)
    monkeypatch.setattr(remotion, "environment_problem", lambda settings, *args, **kwargs: None)
    monkeypatch.setattr(remotion, "render_ims_overlay", render)
    monkeypatch.setattr(remotion, "upload_public", upload)
    monkeypatch.setattr(remotion, "ZosSettings", lambda: object())
    data = case(composition_case)
    if playground:
        data["playground"] = {"mode": "standard", "source_task_id": "sample"}
    data["duration_ms"] = duration * 1000
    events = []
    async def log(event, **details):
        """保存实际回调快照，验证源码只在 sources 中留一份，实例通过指纹关联。"""
        events.append((event, deepcopy(details)))
    with caplog.at_level("INFO", logger=remotion.logger.name):
        result = await remotion.render("task", data, 10, log=log)
    assert result["duration"] == duration and result["frames"] == frames
    keys = {"video_url", "duration", "width", "height", "fps", "frames"}
    assert set(result) == (keys | {"mask_video_url"} if paired else keys)
    [entry] = [record for record in caplog.records if record.msg.startswith("Remotion performance task_id=")]
    performance = json.loads(entry.args[-1])
    assert all(performance[key] >= 0 for key in ("plan_ms", "slot_wait_ms", "text_fit_ms", "upload_ms", "total_ms"))
    assert (performance["slot_wait_ms"], performance["resource_wait_ms"]) == (0, 2000)
    assert "旧例字" not in entry.getMessage() and "https://" not in entry.getMessage()
    assert not (tmp_path / "composition-overlays" / "task").exists()
    render_input = next(details["input"] for event, details in events if event == "step_started" and details["step"] == "remotion_video")
    assert render_input["frames"] == frames and render_input["instances"]
    assert all("code" not in item and len(item["code_sha256"]) == 64 for item in render_input["instances"])
    sources = {hashlib.sha256(CODE.encode()).hexdigest(): CODE}
    assert render_input["sources"] == sources
    plan_input = next(details["input"] for event, details in events if event == "step_started" and details["step"] == "remotion_plan")
    assert plan_input["sources"] == sources
    # 多次排版与渲染在各自字段内复用源码，输入输出各留一份，展开后还原各阶段。
    columns = None
    for event, details in events:
        columns = execution_log.add_event(columns, event, {"stage": "assembling", "status": "processing"}, details,
                                          datetime.now(execution_log.BEIJING))
    for field in ("input", "output"):
        assert json.dumps(columns["remotion"][field]).count(json.dumps(CODE)) == 1
    expanded = execution_log.expand_columns(columns)["remotion"]
    assert all(item["data"]["sources"] == sources for item in expanded["input"] if "sources" in item["data"])
    uploaded = next(details["output"] for event, details in events if event == "step_finished" and details["step"] == "remotion_upload")
    assert uploaded["video_url"] == result["video_url"] == ("https://zos.test/color.mp4" if paired else "https://zos.test/overlay.webm")
    if paired:
        assert uploaded["mask_video_url"] == result["mask_video_url"] == "https://zos.test/mask.mp4"


@pytest.mark.anyio
async def test_unreadable_mask_does_not_save_partial_result_or_submit_ims(composition_case, composition_runtime, monkeypatch, tmp_path):
    """彩色片已上传但遮罩不可读时停止组装，不保存半对地址或创建 IMS 请求。"""
    settings = Settings(_env_file=None)
    slot = asyncio.Semaphore(1)
    async def runtime():
        """只复用本地准入；渲染和上传使用测试文件。"""
        return SimpleNamespace(settings=settings, store=SimpleNamespace(root=tmp_path), harness=SimpleNamespace(renderer=None),
                               overlays=SimpleNamespace(slot=slot, capacity=RenderCapacity(settings)))
    async def render(renderer, overlay, work, **kwargs):
        """模拟已经通过媒体探测的同一对彩色片与遮罩。"""
        color, mask = work / "color.mp4", work / "mask.mp4"
        color.write_bytes(b"color")
        mask.write_bytes(b"alpha")
        return color, mask
    def upload(files, config, timeout):
        """模拟上传器完成第一个对象后，第二个对象的匿名 GET 失败。"""
        assert [path.name for path, _, _ in files] == ["color.mp4", "mask.mp4"] and not slot.locked()
        raise ValueError("mask is not publicly readable")
    monkeypatch.setattr(remotion, "sprite_runtime", runtime)
    monkeypatch.setattr(remotion, "environment_problem", lambda *_: None)
    monkeypatch.setattr(remotion, "render_ims_overlay", render)
    monkeypatch.setattr(remotion, "upload_public", upload)
    monkeypatch.setattr(remotion, "ZosSettings", lambda: object())
    data = case(composition_case)
    store.initialize_schema()
    record = store.create(data["request"], composition_runtime.settings.output())
    record = store.advance(record, "assembling", template=composition_case["template"], matches=composition_case["matches"],
                           duration_ms=8000, avatar_duration_ms=8000, segmentation=data["segmentation"], remotion=data["remotion"])
    with pytest.raises(CompositionError) as failed:
        await service.Job(composition_runtime, record, composition_runtime.settings).assemble()
    assert failed.value.error["code"] == "remotion_render_failed" and "publicly readable" in str(failed.value.__cause__)
    saved = store.get(record["task_id"])["data"]
    assert "remotion_result" not in saved and "ims_request" not in saved


def test_render_source_versions_are_preserved_without_per_instance_copies():
    """同源码的多个实例共用一份正文，不同适配版本分别保留且能按实例指纹取回。"""
    codes = [CODE, CODE + "\n// adapted clock", CODE]
    snapshot = remotion.render_inputs(Overlay(1080, 1920, 30, 240, [{"code": code} for code in codes]))
    assert len(snapshot["sources"]) == 2
    assert [snapshot["sources"][item["code_sha256"]] for item in snapshot["instances"]] == codes
    assert all("code" not in item for item in snapshot["instances"])


@pytest.mark.anyio
async def test_resource_timeout_has_a_distinct_composition_error(composition_case, monkeypatch, tmp_path):
    """容量超时不会被归为渲染器故障，公开可重试摘要且不泄漏名额或预算。"""
    settings = Settings(_env_file=None, overlay_resource_wait_seconds=.02)
    overlays = SimpleNamespace(slot=asyncio.Semaphore(1), capacity=RenderCapacity(settings))
    async def runtime():
        return SimpleNamespace(settings=settings, store=SimpleNamespace(root=tmp_path), overlays=overlays)
    monkeypatch.setattr(remotion, "sprite_runtime", runtime)
    monkeypatch.setattr(remotion, "environment_problem", lambda settings, *args, **kwargs: None)
    monkeypatch.setattr(render_resources, "memory_headroom", lambda reserve: 0)
    with pytest.raises(CompositionError) as error:
        await remotion.render("task", case(composition_case), 10)
    assert error.value.error == {"code": "remotion_resource_unavailable", "message": "渲染资源暂时不足，请稍后重试", "stage": "assembling"}
    assert not overlays.slot.locked() and overlays.capacity.chunks == 0


@pytest.mark.parametrize("prefix", ["remotion-error-", "remotion-worker-"])
def test_partial_or_corrupt_remotion_diagnostic_is_rewritten(tmp_path, monkeypatch, prefix):
    """异常与 worker 详情半写入后可重试，已有损坏副本也会修复，完整正文才复用。"""
    work = tmp_path / "work" / "task"
    work.mkdir(parents=True)
    (work / "worker.log").write_text('worker failed password="hidden-worker"')
    error = RuntimeError('render failed password="hidden-error"')
    original = Path.write_text

    def fail_partial(path, *args, **kwargs):
        """指定诊断正文只写十字节后失败，不影响另一个诊断文件。"""
        if path.name.startswith(prefix):
            path.write_bytes(b"incomplete")
            raise OSError("disk full")
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "write_text", fail_partial)
    with pytest.raises(OSError, match="disk full"):
        remotion.preserve_failure(work, error)
    private = execution_log.LOG_ROOT / "video_composition" / "task" / "errors"
    assert not list(private.glob(f"{prefix}*.log"))
    monkeypatch.setattr(Path, "write_text", original)
    remotion.preserve_failure(work, error)
    expected = {path: path.read_bytes() for path in private.iterdir()}
    assert len(expected) == 2
    damaged = next(path for path in expected if path.name.startswith(prefix))
    damaged.write_bytes(b"\xffbroken")
    remotion.preserve_failure(work, error)
    assert {path: path.read_bytes() for path in private.iterdir()} == expected
    for path, content in expected.items():
        assert hashlib.sha256(content).hexdigest() in path.name
        assert b"hidden-" not in content


@pytest.mark.anyio
@pytest.mark.parametrize("diagnostic_writable", [True, False])
@pytest.mark.parametrize("worker_output", [
    'Timed out after 25000 ms password="hidden-worker"',
    '{"message":"Timed out after 25000 ms","api_key":"hidden-worker"}',
    '[{"message":"Timed out after 25000 ms","token":"hidden-worker"}]',
])
async def test_render_failure_keeps_private_cause_before_cleanup(composition_case, composition_runtime, composition_logs, monkeypatch, tmp_path, diagnostic_writable, worker_output):
    """文本或 JSON worker 日志均脱敏保存；诊断写入失败也不掩盖原渲染错误。"""
    slot = asyncio.Semaphore(1)
    runtime = SimpleNamespace(settings=Settings(_env_file=None, overlay_max_seconds=120), store=SimpleNamespace(root=tmp_path),
                              overlays=SimpleNamespace(slot=slot, capacity=RenderCapacity(Settings(_env_file=None))), harness=SimpleNamespace(renderer="renderer"))
    async def get_runtime():
        """使用隔离目录和独立名额，不访问实际渲染服务。"""
        return runtime
    async def fail(renderer, overlay, work, *, chunk_concurrency, frame_concurrency, log):
        """模拟 Chrome 连接失败，被 overlay 层包装为安全错误。"""
        (work / "media").mkdir(parents=True)
        (work / "worker.log").write_text("stale legacy worker output")
        (work / "media" / "worker.log").write_text(worker_output)
        (work / "overlay.webm").write_bytes(b"partial-video")
        try:
            raise RuntimeError("private browser connection timeout")
        except RuntimeError as cause:
            raise OverlayError("render_failed", "叠加视频渲染失败") from cause
    def unwritable(work, error):
        """模拟磁盘写入故障，不掩盖浏览器的原始失败。"""
        raise OSError("disk unavailable")
    monkeypatch.setattr(remotion, "sprite_runtime", get_runtime)
    monkeypatch.setattr(remotion, "environment_problem", lambda settings, *args, **kwargs: None)
    monkeypatch.setattr(remotion, "render_ims_overlay", fail)
    if not diagnostic_writable:
        monkeypatch.setattr(remotion, "preserve_failure", unwritable)
    legacy = tmp_path / "composition-overlay-failures" / "task" / "error.log"
    legacy.parent.mkdir(parents=True)
    legacy.write_text("历史诊断")
    store.initialize_schema()
    record = store.advance(store.create(composition_case["request"], {}, task_id="task"), "assembling")
    with pytest.raises(CompositionError) as caught:
        await composition_runtime.step(record, "remotion_render", lambda: remotion.render("task", case(composition_case), 10), {})
    assert caught.value.error == {"code": "remotion_render_failed", "message": "叠加视频渲染失败", "stage": "assembling"}
    store.advance(record, "failed", status="failed", error=caught.value.error,
                  diagnostics=execution_log.exception_details(caught.value))
    entries = execution_log.expand_columns(composition_logs("task", raw=True)[0])["remotion"]["error_log"]
    assert [entry["action"] for entry in entries] == ["remotion_render.step_failed", "remotion_render.task_finished"]
    assert "private browser connection timeout" not in json.dumps(entries)
    assert not slot.locked()
    assert not (tmp_path / "composition-overlays" / "task").exists()
    private = execution_log.LOG_ROOT / "video_composition" / "task" / "errors"
    for entry in entries:
        relative = Path(entry["error"]["detail_log_path"])
        assert not relative.is_absolute()
        linked = execution_log.LOG_ROOT / "video_composition" / "task" / relative
        assert linked.is_file()
        if diagnostic_writable:
            assert relative.name.startswith("remotion-error-")
            assert linked.parent == private
        else:
            assert relative.parent == Path("errors")
            assert "private browser connection timeout" not in linked.read_text()
    if diagnostic_writable:
        worker_text = next(private.glob("remotion-worker-*.log")).read_text()
        assert "25000 ms" in worker_text and "hidden-worker" not in worker_text
        detail = next(private.glob("remotion-error-*.log")).read_text()
        assert "RuntimeError: private browser connection timeout" in detail and "OverlayError" in detail
        assert len(list(private.iterdir())) == 2
        assert private.stat().st_mode & 0o777 == 0o700
        # JSON 单独未超限，加入 Remotion 文件才超限；已结束任务应整体清理。
        monkeypatch.setattr(execution_log, "MAX_BYTES", sum(path.stat().st_size for path in private.parent.glob("*.json")))
        execution_log.cleanup(store.finished_tasks)
        assert not private.parent.exists()
    assert legacy.read_text() == "历史诊断"


# 场景：渲染前的计划/时长适配打包失败时，公开错误只有固定摘要，打包器 stderr 等根因须进入私有诊断。
@pytest.mark.anyio
async def test_plan_failure_keeps_private_cause(composition_case, monkeypatch, tmp_path):
    """打包失败不进入渲染名额，但异常链与子进程 stderr 仍私有保存，工作目录照常清理。"""
    runtime = SimpleNamespace(settings=Settings(_env_file=None, overlay_max_seconds=120), store=SimpleNamespace(root=tmp_path))
    async def get_runtime():
        """使用隔离目录，不访问实际渲染服务。"""
        return runtime
    def fail(data, max_seconds, *, timeline=None, transition_seed=""):
        """模拟时长适配打包器缺少依赖：原因只在 stderr 中。"""
        try:
            raise subprocess.CalledProcessError(1, ["node"], stderr="Cannot find module 'esbuild'")
        except subprocess.CalledProcessError as cause:
            raise ContentError("Remotion 合成时长适配打包失败") from cause
    monkeypatch.setattr(remotion, "sprite_runtime", get_runtime)
    monkeypatch.setattr(remotion, "plan", fail)
    with pytest.raises(CompositionError) as caught:
        await remotion.render("task", case(composition_case), 10)
    assert caught.value.error["code"] == "remotion_asset_not_adapted"
    detail = next((execution_log.LOG_ROOT / "video_composition" / "task" / "errors").glob("remotion-error-*.log")).read_text()
    assert "CalledProcessError" in detail and "Cannot find module 'esbuild'" in detail
    assert not (tmp_path / "composition-overlays" / "task").exists()


@pytest.mark.anyio
async def test_render_failure_is_terminal_not_sample_fallback(composition_case, monkeypatch, tmp_path):
    """资产已适配但渲染环境不可用时整单失败，不提交无字效成片。"""
    async def runtime():
        """仅提供计划所需配置与私有诊断目录，不提供可降级渲染器。"""
        return SimpleNamespace(settings=Settings(_env_file=None, overlay_max_seconds=120), store=SimpleNamespace(root=tmp_path))
    monkeypatch.setattr(remotion, "sprite_runtime", runtime)
    monkeypatch.setattr(remotion, "environment_problem", lambda settings, *args, **kwargs: "unavailable")
    with pytest.raises(CompositionError) as error:
        await remotion.render("task", case(composition_case), 10)
    assert error.value.error["code"] == "remotion_render_environment_unavailable"


@pytest.mark.anyio
@pytest.mark.parametrize("seconds", [15, 16])
async def test_composition_preflight_uses_actual_chunk_count(composition_case, monkeypatch, tmp_path, seconds):
    """合成的真实预检允许无 FFmpeg 的单块输出，多块时在申请容量与渲染前失败。"""
    from server.remotion_templates import overlay_render
    path = tmp_path / "environment-file"
    path.write_bytes(b"file")
    settings = Settings(_env_file=None, browser_executable=path, font_regular=path, font_bold=path)
    slot = asyncio.Semaphore(1)
    capacity = RenderCapacity(settings)
    async def runtime():
        return SimpleNamespace(settings=settings, store=SimpleNamespace(root=tmp_path),
                               overlays=SimpleNamespace(slot=slot, capacity=capacity), harness=SimpleNamespace(renderer=None))
    called = []
    async def render(renderer, overlay, work, **kwargs):
        called.append(True)
        output = work / "overlay.webm"
        output.write_bytes(b"video")
        return output, None
    async def fit(*args):
        pass
    monkeypatch.setattr(remotion, "sprite_runtime", runtime)
    monkeypatch.setattr(overlay_render.shutil, "which", lambda tool: None if tool == "ffmpeg" else "/usr/bin/" + tool)
    monkeypatch.setattr(remotion, "render_ims_overlay", render)
    monkeypatch.setattr(remotion, "fit_texts", fit)
    monkeypatch.setattr(remotion, "upload_public", lambda *args: ["https://zos.example/video.webm"])
    monkeypatch.setattr(remotion, "ZosSettings", lambda: object())
    data = case(composition_case)
    data["duration_ms"] = seconds * 1000
    if seconds == 15:
        assert (await remotion.render("task", data, 10))["duration"] == seconds
        assert called == [True]
    else:
        with pytest.raises(CompositionError) as error:
            await remotion.render("task", data, 10)
        assert error.value.error["code"] == "remotion_render_environment_unavailable"
        assert not called and not slot.locked() and capacity.chunks == 0


def visual_case(composition_case):
    """一份只含透明滤镜摆放的快照：无论请求文字如何都会实际渲染。"""
    data = case(composition_case, None)
    sprite = asset()
    sprite.kind = pb.SPRITE_KIND_FILTER_OVERLAY
    sprite.config_schema_json, sprite.default_config_json = '{"type":"object","properties":{}}', '{}'
    data["remotion"]["assets"] = {sprite.sprite_id: MessageToDict(sprite, preserving_proto_field_name=True)}
    data["remotion"]["placements"][0]["sprite_id"] = sprite.sprite_id
    return data


# 场景：只有无内容可显示的文字绑定（例如请求没有标题）时不要求渲染环境，合成照常继续。
@pytest.mark.anyio
@pytest.mark.parametrize("saved_mode", [False, True])
async def test_environment_check_skips_bindings_without_content(composition_case, monkeypatch, saved_mode):
    """标题绑定遇空标题、字幕绑定遇无声模式都不会渲染，因此不读取 Remotion 运行时；滤镜总会渲染。"""
    async def runtime():
        """记录被调用，说明本单确实需要渲染环境。"""
        called.append(True)
        return SimpleNamespace(settings=SimpleNamespace())
    called = []
    monkeypatch.setattr(remotion, "sprite_runtime", runtime)
    monkeypatch.setattr(remotion, "environment_problem", lambda settings, *args, **kwargs: "bwrap")
    title = case(composition_case, "title")
    title["request"] = {**title["request"], "title": " "}
    subtitle = case(composition_case, "subtitle")
    subtitle["request"] = {**subtitle["request"], "audioUrl": None, "videoUrl": None, "processRules": {"videoDuration": 8},
                           "materials": [{"fileUrl": "https://media.test/a.jpg", "type": "image"}]}
    if saved_mode:
        subtitle["request"].update(compositionMode="materials_silent", text=None,
                                   videoUrl=composition_case["request"]["videoUrl"])
    for data in (title, subtitle, {**title, "remotion": {"placements": []}}):
        await remotion.require_environment(data)
    assert remotion.plan(subtitle, 120) is None
    assert called == []
    with pytest.raises(CompositionError) as error:
        await remotion.require_environment(visual_case(composition_case))
    assert called == [True] and error.value.error["code"] == "remotion_render_environment_unavailable"


@pytest.mark.anyio
@pytest.mark.parametrize("paired", [False, True], ids=["historical-webm", "color-and-mask"])
async def test_assemble_reuses_saved_overlay_and_keeps_ims_text(composition_case, composition_runtime, monkeypatch, paired):
    """恢复直接复用单文件或成对结果；同一 IMS 提交保留完整遮罩、起止时钟与字幕轨。"""
    data = case(composition_case)
    data.update(template=composition_case["template"], matches=composition_case["matches"])
    result = {"video_url": "https://zos.test/overlay.webm", "duration": 8}
    if paired:
        result.update(video_url="https://zos.test/color.mp4", mask_video_url="https://zos.test/mask.mp4")
    store.initialize_schema()
    record = store.create(data["request"], {**data["output"], "region_id": "cn-shanghai"}, "https://app.test")
    record = store.advance(record, "assembling", **{key: value for key, value in data.items() if key not in ("request", "output")}, remotion_result=result)
    async def should_not_render(*args):
        """已持久化结果不重复编码或上传。"""
        pytest.fail("重复渲染")
    async def storage(self):
        """无需真实 IMS 账号即可组装最终提交。"""
        return "bucket.oss-cn-shanghai.aliyuncs.com"
    monkeypatch.setattr(remotion, "render", should_not_render)
    monkeypatch.setattr(service.media, "video_duration", should_not_render)
    monkeypatch.setattr(service.ims.IMS, "storage_location", storage)
    job = service.Job(composition_runtime, record, composition_runtime.settings)
    await job.assemble()
    timeline = job.record["data"]["timeline"]
    assert len(timeline["SubtitleTracks"]) == 3
    overlay = timeline["VideoTracks"][-1]["VideoTrackClips"][0]
    assert (overlay["TimelineIn"], overlay["TimelineOut"], overlay["MediaURL"]) == (0, 8, result["video_url"])
    if paired:
        assert overlay["MaskVideoUrl"] == result["mask_video_url"]
    else:
        assert "MaskVideoUrl" not in overlay
    frozen_request = job.record["data"]["ims_request"]
    assert json.loads(frozen_request["timeline"]) == timeline and frozen_request["client_token"] == record["task_id"]
    assert job.record["stage"] == "submitting"
    submits, polls = [], []
    async def submit(self, payload):
        """确认首单受理，以本次作业号恢复后续轮询。"""
        submits.append(payload)
        return {"JobId": "accepted-overlay"}
    async def poll(self, job_id):
        """第一次查询模拟重启，恢复后从同一云作业读取结果。"""
        polls.append(job_id)
        if len(polls) == 1:
            raise asyncio.CancelledError
        return {"MediaProducingJob": {"JobId": job_id, "Status": "Success", "MediaId": "video-id", "Duration": 8}}
    async def result_ready(self, provider):
        """成片转存另有覆盖，此处只检查真实的云结果已持久化。"""
        assert self.record["data"]["result"]["mediaId"] == "video-id"
    monkeypatch.setattr(service.ims.IMS, "submit", submit)
    monkeypatch.setattr(service.ims.IMS, "get", poll)
    monkeypatch.setattr(service.Job, "wait_for_result", result_ready)
    with pytest.raises(asyncio.CancelledError):
        await job.render()
    restored = store.get(record["task_id"])
    assert restored["data"]["ims_request"] == frozen_request and restored["stage"] == "rendering"
    await service.Job(composition_runtime, restored, composition_runtime.settings).render()
    assert submits == [frozen_request] and polls == ["accepted-overlay", "accepted-overlay"]


# 捕获显式测试开关；测试夹具稍后清理进程配置，不影响本地集成选择。
REAL_RENDER = os.environ.get("IMV_TEST_RENDERER") == "1"
RENDER_PATHS = {key: os.environ.get(key) for key in ("IMV_BROWSER_EXECUTABLE", "IMV_FONT_REGULAR", "IMV_FONT_BOLD")}


@pytest.mark.skipif(not REAL_RENDER, reason="set IMV_TEST_RENDERER=1 for real dynamic overlay")
def test_real_subtitles_replace_text_and_use_actual_interval(composition_case, tmp_path):
    """已适配资产经隔离 Chromium 输出 VP9 Alpha：空隙透明，实际文字驱动颜色，1 帧可见且尾帧淡出。"""
    from server.remotion_templates.renderer import Renderer
    from server.remotion_templates.settings import Settings
    from server.remotion_templates.overlay_render import render_overlay

    preset = {"type": "object", "x-imv-dynamic-duration": True, "properties": {
        "text": {"type": "string", "x-imv-role": "text"}, "frames": {"type": "integer", "x-imv-role": "duration"},
        "ranges": {"type": "array", "x-imv-role": "keywords"}}, "additionalProperties": False}
    code = """import React from 'react';
import {AbsoluteFill, useCurrentFrame, useVideoConfig} from 'remotion';
/** 单帧保留正文；其他长度按实际区间安排出场。 */
export default function Label(p: {text:string; frames:number; ranges:number[][]}) {
 const f = useCurrentFrame(), d = useVideoConfig().durationInFrames;
 const valid = p.frames === d;
 const color = !valid ? '#000000' : p.text === '甲' ? '#00ff00' : p.text === '乙' ? '#ff0000' : '#0000ff';
 return <AbsoluteFill style={{background:color, opacity:d <= 3 ? 1 : Math.min(1, (d-f)/2)}}>{p.text}</AbsoluteFill>;
}"""
    data = case(composition_case)
    data.update(duration_ms=1600, output={"width":180,"height":320,"fps":30})
    sprite = asset()
    sprite.tsx_code = code
    sprite.code_sha256 = hashlib.sha256(code.encode()).hexdigest()
    sprite.config_schema_json = json.dumps(preset)
    sprite.default_config_json = json.dumps({"text": "旧例字", "frames": 90, "ranges": [[0, 3]]})
    data["remotion"]["assets"] = {sprite.sprite_id: MessageToDict(sprite, preserving_proto_field_name=True)}
    data["remotion"]["placements"][0]["sprite_id"] = sprite.sprite_id
    data["segmentation"]["segments"] = [
        {"segment_id":i+1,"text":text,"keyword":text if i == 0 else "", "level":1,"group_id":[1,1],"start_time":start,"end_time":end}
        for i,(text,start,end) in enumerate([( "甲",0.1,0.3),("乙",0.6,19/30),("甲",0.9,1.5)])]
    configured = {field:Path(RENDER_PATHS[key]) for field,key in [("browser_executable","IMV_BROWSER_EXECUTABLE"),("font_regular","IMV_FONT_REGULAR"),("font_bold","IMV_FONT_BOLD")] if RENDER_PATHS[key]}
    settings = Settings(_env_file=None, data_dir=tmp_path / "state", **configured)
    video = asyncio.run(render_overlay(Renderer(settings), remotion.plan(data, 120), tmp_path / "render"))
    for frame, color, alpha in [(0,None,0),(3,"green",1),(8,"green",0.5),(12,None,0),(18,"red",1),(44,"green",0.5),(47,None,0)]:
        pixels = subprocess.run(["ffmpeg","-v","error","-c:v","libvpx-vp9","-i",str(video),"-vf",f"select=eq(n\\,{frame})","-frames:v","1","-f","rawvideo","-pix_fmt","rgba","-"], capture_output=True,check=True).stdout
        pixel = pixels[(100*180+100)*4:][:4]
        assert pixel[3]/255 == pytest.approx(alpha,abs=0.05)
        if color:
            assert pixel[1 if color == "green" else 0] > 240


@pytest.mark.anyio
async def test_snapshot_survives_binding_edit(composition_case, template_db):
    """共享资产读取后，修改模板轨道不会替换已受理任务的资产集合。"""
    from datetime import UTC, datetime
    from server.remotion_templates import sprite_store
    from server.template.schema import Template
    data = case(composition_case)
    sprite_id, published = next(iter(data["remotion"]["assets"].items()))
    sprite_store.insert(sprite_id=sprite_id, source_version_id=str(uuid4()), kind=1,
                        text_prop="", keywords_prop="", published_at=datetime.now(UTC), data=published)
    template = Template.model_validate({**composition_case["template"], "tracks": [{
        "id": "text", "target": "remotion", "sprite_id": sprite_id, "start_mode": "seconds",
        "start": 1, "duration": 2, "text_target": "subtitle", "editor": {},
    }]})
    data["remotion"] = await remotion.snapshot(template)
    data["template"] = composition_case["template"]
    assert data["remotion"]["placements"][0]["text_target"] == "subtitle"
    assert data["remotion"]["placements"][0]["transition_boundary"] is None
    template.tracks.clear()
    assert remotion.plan(data, 120).instances
    assert (await remotion.snapshot(template))["placements"] == []


@pytest.mark.anyio
async def test_fixed_text_uses_snapshot_intervals_and_keeps_ims(composition_case, monkeypatch):
    """冻结同一资产的独立文案与时间，按实际片长截尾、跳过越界，保留原 IMS 标题、字幕和普通气泡。"""
    from server.template.schema import Template
    from server.video_composition.timeline import build_timeline
    from .conftest import remotion_track

    sprite = asset()
    monkeypatch.setattr(remotion.sprites, "get", lambda _: sprite)
    data = case(composition_case)
    template = deepcopy(composition_case["template"])
    for index, (mode, start, length) in enumerate([("seconds", 1.5, 2), ("percent", 75, None),
                                                   ("seconds", 7.5, 3), ("seconds", 8, 1)]):
        template["tracks"].append(remotion_track(f"bubble-{index}", sprite_id=sprite.sprite_id,
            start_mode=mode, start=start, duration=length,
            editor={"remotion": {"fixedText": f"今日特惠 {index}！", "transform": {"x": 40 + index}}}))
    frozen = Template.model_validate(template)
    data.update(template=template, remotion=await remotion.snapshot(frozen))
    frozen.tracks[-4].editor.remotion.fixed_text = "模板后续改动"
    overlay = remotion.plan(data, 120)
    assert [(item["start_frame"], item["duration_frames"]) for item in overlay.instances] == [(45, 60), (180, 60), (225, 15)]
    for index, item in enumerate(overlay.instances):
        assert item["config"]["layer"] == {"text": f"今日特惠 {index}！", "ranges": [], "color": "#ffffff",
                                           "frames": item["duration_frames"]}
        assert item["host"]["transform"]["x"] == 40 + index
    original, _ = build_timeline(**composition_case)
    actual, _ = build_timeline(**{**composition_case, "template": template})
    assert actual["SubtitleTracks"] == original["SubtitleTracks"]

    # 无声无标题也显示固定文案；没有业务文字时仍须预检字效环境。
    data["request"].update(compositionMode="materials_silent", title="", text=None, audioUrl=None,
                           processRules={"videoDuration": 8}, materials=[{"fileUrl": "https://media.test/a.jpg", "type": "image"}])
    data.pop("segmentation")
    assert remotion.plan(data, 120).instances == overlay.instances
    monkeypatch.setattr(remotion, "sprite_runtime", lambda: asyncio.sleep(0, result=SimpleNamespace(settings=None)))
    monkeypatch.setattr(remotion, "environment_problem", lambda _: "bwrap")
    with pytest.raises(CompositionError) as error:
        await remotion.require_environment(data)
    assert error.value.error["code"] == "remotion_render_environment_unavailable"


def test_fixed_text_rounds_decimal_half_frames_up(composition_case):
    """片长 8.2 秒的 25% 为 61.5 帧，按半帧进位从第 62 帧开始显示一秒。"""
    data = case(composition_case)
    data["duration_ms"] = 8200
    data["remotion"]["placements"][0].update(
        start_mode="percent", start=25, duration=1, editor={"fixed_text": "限量"},
    )
    item, = remotion.plan(data, 120).instances
    assert (item["start_frame"], item["duration_frames"]) == (62, 30)


@pytest.mark.parametrize("duration_ms", [8001, 8020])
def test_fixed_text_through_end_includes_the_last_output_frame(composition_case, duration_ms):
    """不足整帧的片尾会输出第 240 帧；到片尾和截尾气泡均覆盖它，恰好结束的气泡不延长。"""
    data = case(composition_case)
    data["duration_ms"] = duration_ms
    original = data["remotion"]["placements"][0]
    intervals = [(1, None), (1, 8), (1, 7), (8, None), (8, 0.019), (duration_ms / 1000, None)]
    data["remotion"]["placements"] = [
        {**original, "id": f"fixed-{index}", "start_mode": "seconds", "start": start,
         "duration": length, "editor": {"fixed_text": f"气泡{index}"}}
        for index, (start, length) in enumerate(intervals)
    ]
    overlay = remotion.plan(data, 120)
    assert overlay.frames == 241
    assert [(item["start_frame"], item["duration_frames"]) for item in overlay.instances] == [
        (30, 211), (30, 211), (30, 210), (240, 1), (240, 1),
    ]


def test_fixed_bilingual_content_does_not_use_translations(composition_case):
    """四行气泡固定原文及英文同时出现，不注入切片、翻译和关键词。"""
    data = grouped_bilingual_case(composition_case)
    placement = data["remotion"]["placements"][0]
    placement.update(start_mode="seconds", editor={"fixed_text": "新口味\n限时", "fixed_text_en": "New\nLimited"})
    assert not remotion.bilingual_placements(data, subtitles=True, title=True)
    item, = remotion.plan(data, 120).instances
    assert (item["config"]["text"], item["config"]["textEn"]) == ("新口味\n限时", "New\nLimited")
    assert item["config"]["lineStartFrames"] == [0, 0, 0, 0] and item["config"]["keywords"] == []


def test_render_exception_chain_does_not_leak_source():
    """隔离编译器的原始源码片段不能通过异常链进入九模块执行日志。"""
    from server.video_composition.execution_log import exception_details
    try:
        try:
            raise RuntimeError("export default PRIVATE_SOURCE with business text")
        except RuntimeError as cause:
            raise CompositionError("remotion_render_failed", "Remotion 字效渲染或上传失败", "assembling") from cause
    except CompositionError as error:
        details = json.dumps(exception_details(error), ensure_ascii=False)
    assert "PRIVATE_SOURCE" not in details and "业务原文" not in details
    assert "Remotion 字效渲染或上传失败" in details


# 场景：Remotion 错误只公开摘要，但执行日志仍须能定位根因的类型与代码位置，否则只能看到一句固定文案。
def test_render_exception_chain_keeps_root_cause_location():
    """根因保留类型、调用位置与错误码，不保留可能含源码或业务文字的文本。"""
    from server.video_composition.execution_log import exception_details
    def bundle():
        """模拟打包子进程失败，其文本与输出均属私有。"""
        raise subprocess.CalledProcessError(1, ["node", "PRIVATE_SOURCE"], stderr="PRIVATE_SOURCE")
    try:
        try:
            bundle()
        except subprocess.CalledProcessError as cause:
            raise CompositionError("remotion_asset_not_adapted", "Remotion 合成时长适配打包失败", "assembling") from cause
    except CompositionError as error:
        details = exception_details(error)
    root = details["exceptions"][-1]
    assert root["type"] == "CalledProcessError" and "message" not in root
    assert root["frames"][-1]["function"] == "bundle"
    assert "PRIVATE_SOURCE" not in json.dumps(details, ensure_ascii=False)


def test_new_category_preserves_style_transform_and_injects_business_copy(composition_case):
    """上游顶层词列表契约：运营样式和 HostLayer 保留，正文及例词被业务输入覆盖。"""
    from .conftest import published_sprite
    sprite = published_sprite()
    sprite.text_prop, sprite.keywords_prop = "text", "keywords"
    data = case(composition_case)
    data["remotion"]["assets"] = {sprite.sprite_id: MessageToDict(sprite, preserving_proto_field_name=True)}
    item = data["remotion"]["placements"][0]
    item["sprite_id"] = sprite.sprite_id
    item["editor"].update(parameters=[{"key": "color", "string_value": "#FF0000"}, {"key": "text", "string_value": "预览例字"}], transform={"x": 300, "opacity": 0.5})
    first = remotion.plan(data, 120).instances[0]
    assert first["config"]["text"] == "甲乙丙丁"
    assert first["config"]["keywords"] == ["甲乙"]
    assert first["config"]["color"] == "#FF0000"
    assert first["host"]["transform"] == {"x": 300, "opacity": 0.5}


def test_upstream_fixed_asset_is_bundled_once_without_changing_snapshot(composition_case, monkeypatch):
    """上游固定时长资产供标题、多句字幕和气泡共用宿主，每次按自身区间显示，快照不变。"""
    from .conftest import published_sprite
    sprite = published_sprite()
    sprite.text_prop = "text"
    data = case(composition_case)
    data["remotion"]["assets"] = {sprite.sprite_id: MessageToDict(sprite, preserving_proto_field_name=True)}
    item = data["remotion"]["placements"][0]
    item["sprite_id"] = sprite.sprite_id
    data["remotion"]["placements"].append({**item, "editor": {"business_target": "title"}})
    data["remotion"]["placements"].append({**item, "id": "bubble", "start_mode": "percent", "start": 50,
                                           "duration": None, "editor": {"fixed_text": "限时特惠"}})
    before = deepcopy(data)
    bundled = []
    def bundle(value):
        """记录每个资产的打包次数，返回可信宿主测试占位源码。"""
        bundled.append(value.sprite_id)
        return "timed source"
    monkeypatch.setattr(remotion, "retime_source", bundle)
    result = remotion.plan(data, 120)
    assert bundled == [sprite.sprite_id]
    assert [(i["start_frame"], i["duration_frames"]) for i in result.instances] == [(30, 60), (120, 60), (30, 60), (120, 120)]
    assert all(i["code"] == "timed source" for i in result.instances)
    assert [i["config"]["text"] for i in result.instances[:2]] == ["甲乙丙丁", "戊己庚辛"]
    assert result.instances[-1]["config"]["text"] == "限时特惠"
    assert data == before


def test_fixed_asset_rejects_invalid_metadata_and_unsafe_imports():
    """固定时钟必须有合法时长；打包只解析源码，不能借资产导入读取本地文件。"""
    sprite = asset()
    sprite.canvas.preview_frames = 0
    with pytest.raises(RetimingError, match="发布时长"):
        retime_source(sprite)
    sprite.canvas.preview_frames = 90
    sprite.tsx_code = 'import secret from "/etc/passwd"; export default secret;'
    with pytest.raises(RetimingError, match="打包失败") as rejected:
        retime_source(sprite)
    assert "Unsupported Sprite import" in rejected.value.__cause__.stderr


# 场景：业务区间与发布时长不成整数比时，映射到资产的帧号仍须是整数，按帧下标取值的资产不会取到 undefined。
@pytest.mark.parametrize("length", [1, 2, 3, 18, 44, 45, 46, 60, 200, 301])
@pytest.mark.parametrize("preview", [1, 6, 150])
def test_fixed_clock_maps_to_whole_source_frames(tmp_path, length, preview):
    """短/长区间和旧阈值两侧均遍历原时钟；减速产生重复源帧时后续行也不提前显示。"""
    sprite = asset()
    sprite.canvas.preview_frames = preview
    (tmp_path / "timed.mjs").write_text(retime_source(sprite))
    stubs = {
        "react/package.json": '{"name":"react","type":"module","exports":{".":"./index.js","./jsx-runtime":"./jsx-runtime.js"}}',
        "react/index.js": "/** React 替身。 */ export default {};",
        "react/jsx-runtime.js": "/** 元素即普通对象，便于读取上下文。 */ export const jsx = (type, props) => ({type, props}); export const jsxs = jsx;",
        "remotion/package.json": '{"name":"remotion","type":"module","exports":"./index.js"}',
        "remotion/index.js": """/** 由测试设置当前帧与业务区间长度的 Remotion 替身。 */
export const useCurrentFrame = () => globalThis.frame;
export const useVideoConfig = () => ({id: "overlay", fps: 30, durationInFrames: globalThis.length});
export const Internals = {RemotionContextProvider: "provider",
  useRemotionContexts: () => ({compositionManagerCtx: {}, timelineContext: {}, sequenceContext: {}})};""",
    }
    for name, content in stubs.items():
        (tmp_path / "node_modules" / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / "node_modules" / name).write_text(content)
    (tmp_path / "probe.mjs").write_text("""/** 逐帧读取宿主交给资产的发布帧号。 */
import TimedSprite from "./timed.mjs";
globalThis.length = Number(process.argv[2]);
const frames = [], visible = [];
const starts = [0, Math.min(3, globalThis.length - 1), globalThis.length - 1];
for (globalThis.frame = 0; globalThis.frame < globalThis.length; globalThis.frame++) {
  const result = TimedSprite({lineStartFrames: starts});
  const source = result.props.contexts.timelineContext.frame.overlay;
  frames.push(source);
  visible.push(result.props.children.props.lineStartFrames.map((start) => source >= start));
}
console.log(JSON.stringify({frames, visible, starts}));
""")
    result = json.loads(subprocess.run(["node", "probe.mjs", str(length)], cwd=tmp_path, capture_output=True, text=True, check=True).stdout)
    frames = result["frames"]
    assert all(isinstance(frame, int) for frame in frames)
    starts = [0, min(3, length - 1), length - 1]
    assert result["starts"] == starts
    if length <= 2:
        assert frames == [(preview - 1) // 2] * length
        assert result["visible"] == [[True, True, True]] * length
    else:
        assert frames[0] == 0 and frames[-1] == preview - 1 and frames == sorted(frames)
        assert len(set(frames)) == min(preview, length)
        assert result["visible"] == [[frame >= start for start in starts] for frame in range(length)]


@pytest.mark.skipif(not REAL_RENDER, reason="set IMV_TEST_RENDERER=1 for upstream clock regression")
def test_real_upstream_sequences_keep_animation_at_short_long_and_single_frame_intervals(composition_case, tmp_path):
    """真实上游组合器生成固定 Sequence：短/长区间、非零起点、不同帧率、一帧和 Alpha 空隙。"""
    from server.remotion_templates.tools.compose import compose_source
    from server.remotion_templates.renderer import Renderer
    from server.remotion_templates.settings import Settings
    from server.remotion_templates.overlay_render import render_overlay

    code = """import React from 'react';
import {AbsoluteFill, useCurrentFrame, useVideoConfig} from 'remotion';
/** 固定原动画第 0～2 帧淡入、第 5～7 帧淡出；参数替换错误会变成蓝色。 */
export default function Text(p) {
 const f = useCurrentFrame(), c = useVideoConfig();
 const valid = c.durationInFrames === 8 && c.fps === 24;
 const color = !valid ? '#0000ff' : p.text === '甲' && p.keywords[0] === '甲' ? '#00ff00' : '#ff0000';
 return <AbsoluteFill style={{background: color, opacity: Math.max(0, Math.min(1, f/2, (7-f)/2))}}/>;
}"""
    schema = {"type": "object", "properties": {"text": {"type": "string"},
              "keywords": {"type": "array", "items": {"type": "string"}}}, "additionalProperties": False}
    # 内层从第 2 帧开始，验证时钟既不会沿用外层绝对时间，也不受外层短 Sequence 截断。
    source, schema, defaults = compose_source([{"instance_id": "label", "preset": {"code": code, "parameter_schema": schema},
        "parameters": {"text": "旧例字", "keywords": ["旧词"]},
        "layout": {"x": 0, "y": 0, "width": 180, "height": 320, "z_index": 0},
        "timing": {"start_frame": 2, "duration_frames": 8}}],
        [{"name": key, "title": key, "targets": [{"instance_id": "label", "parameter": key}]} for key in ["text", "keywords"]])
    sprite = asset()
    sprite.tsx_code, sprite.code_sha256 = source, hashlib.sha256(source.encode()).hexdigest()
    sprite.canvas.fps, sprite.canvas.preview_frames = 24, 10
    sprite.text_prop, sprite.keywords_prop = "text", "keywords"
    sprite.config_schema_json, sprite.default_config_json = json.dumps(schema), json.dumps(defaults)
    data = case(composition_case)
    data.update(duration_ms=3500, output={"width": 180, "height": 320, "fps": 30})
    data["remotion"]["assets"] = {sprite.sprite_id: MessageToDict(sprite, preserving_proto_field_name=True)}
    data["remotion"]["placements"][0]["sprite_id"] = sprite.sprite_id
    data["segmentation"]["segments"] = [
        {"segment_id": i+1, "text": text, "keyword": text, "level": 1, "group_id": [1, 1], "start_time": start/30, "end_time": end/30}
        for i, (text, start, end) in enumerate([("甲", 3, 9), ("乙", 30, 90), ("甲", 96, 97), ("乙", 100, 102)])]
    paths = {field: Path(RENDER_PATHS[key]) for field, key in [("browser_executable", "IMV_BROWSER_EXECUTABLE"),
        ("font_regular", "IMV_FONT_REGULAR"), ("font_bold", "IMV_FONT_BOLD")] if RENDER_PATHS[key]}
    settings = Settings(_env_file=None, data_dir=tmp_path / "state", overlay_render_timeout_seconds=180, **paths)
    video = asyncio.run(render_overlay(Renderer(settings), remotion.plan(data, 120), tmp_path / "render"))
    pixels = subprocess.run(["ffmpeg", "-v", "error", "-c:v", "libvpx-vp9", "-i", str(video),
        "-f", "rawvideo", "-pix_fmt", "rgba", "-"], capture_output=True, check=True).stdout
    # 短动画遍历整数发布帧：输出第 5/7 帧采样源第 4/7 帧，内层为第 2/5 帧，均完全可见。
    # 长区间第 50/88 帧采样源第 3/9 帧，内层为第 1/7 帧，alpha 为 0.5/0；一/二帧保持可见。
    for frame, color, alpha in [(0,None,0),(3,None,0),(5,"green",1),(6,"green",1),(7,"green",1),
        (8,None,0),(15,None,0),(50,"red",0.5),(65,"red",1),(88,None,0),(89,None,0),
        (90,None,0),(96,"green",1),(97,None,0),(100,"red",1),(101,"red",1),(102,None,0)]:
        offset = (frame*180*320 + 100*180+100)*4
        pixel = pixels[offset:offset+4]
        assert pixel[3]/255 == pytest.approx(alpha, abs=0.06), (frame, list(pixel))
        if color:
            assert pixel[1 if color == "green" else 0] > 225, (frame, list(pixel))


def fitted_case(composition_case, code="", title="甲乙丙丁", font_size=64):
    """一个带 text、fontSize（默认 font_size）参数的上游字效作标题：源码为 code，按固定时钟播放（不声明动态时长）。"""
    from .conftest import published_sprite
    sprite = published_sprite()
    sprite.text_prop = "text"
    sprite.default_config_json = json.dumps({**json.loads(sprite.default_config_json), "fontSize": font_size}, ensure_ascii=False)
    sprite.tsx_code, sprite.code_sha256 = code, hashlib.sha256(code.encode()).hexdigest()
    data = case(composition_case, target="title")
    data["request"]["title"] = title
    data["remotion"]["assets"] = {sprite.sprite_id: MessageToDict(sprite, preserving_proto_field_name=True)}
    data["remotion"]["placements"][0]["sprite_id"] = sprite.sprite_id
    return data, sprite


# 场景：合成里的标题与字幕交给 Remotion 渲染时，实例带上资产与实际显示的文字，供渲染前的排版预检测量。
def test_plan_names_the_sprite_and_text_for_the_fit(composition_case, monkeypatch):
    """标题实例的 sprite_id 是快照里的资产，text 是请求标题。"""
    monkeypatch.setattr(remotion, "retime_source", lambda sprite: "timed source")
    data, sprite = fitted_case(composition_case, title="一个业务标题")
    [instance] = remotion.plan(data, 120).instances
    assert (instance["sprite_id"], instance["text"], instance["code"]) == (sprite.sprite_id, "一个业务标题", "timed source")


# 场景：预检测量合成真正运行的源码（固定时钟包装），在资产自己的画布上排版，成片尺寸用于计算 cover 后的可见部分。
def test_fit_request_carries_the_rendered_code_and_the_sprite_canvas(composition_case, monkeypatch, tmp_path):
    """横版成片里的竖版字效：请求的成片是 1920x1080，Sprite 画布是 1080x1920，源码是时钟包装后的源码，文字是请求标题。"""
    from server.remotion_templates.overlay_render import fit_texts

    class Recorder:
        """记录排版预检请求，并回答所有文字都放得下。"""

        settings = SimpleNamespace(render_timeout_seconds=180)
        requests: list[dict] = []

        def worker_browser_path(self):
            """返回固定浏览器路径。"""
            return "/browser"

        async def run_worker(self, directory, *, worker=None, timeout_seconds=None, cpu_seconds=None):
            """保存请求，按原字号作答。"""
            request = json.loads((directory / "request.json").read_text())
            self.requests.append(request)
            return {"fits": [[{"index": item["index"], "fits": True, "size": item["values"]["fontSize"]} for item in sprite["fit"]]
                             for sprite in request["sprites"]]}

    monkeypatch.setattr(remotion, "retime_source", lambda sprite: "timed source")
    data, sprite = fitted_case(composition_case, title="一个业务标题")
    data["output"] = {"width": 1920, "height": 1080, "fps": 30}
    renderer = Recorder()
    asyncio.run(fit_texts(renderer, remotion.plan(data, 120), {sprite.sprite_id: sprite}, tmp_path / "fit"))
    [request] = renderer.requests
    [measured] = request["sprites"]
    assert (request["composition"]["width"], request["composition"]["height"]) == (1920, 1080)
    assert (measured["code"], measured["canvas"]) == ("timed source", {"width": 1080, "height": 1920})
    assert [item["text"] for item in measured["fit"]] == ["一个业务标题"]


# 场景：合成渲染先在共享名额内做排版预检、再渲染；放不下的标题以 remotion_text_too_long 失败，不出被裁切的成片。
@pytest.mark.anyio
async def test_render_fits_texts_in_the_slot_and_reports_text_too_long(composition_case, monkeypatch, tmp_path):
    """预检拿到快照里的发布资产且已占名额；它拒绝时任务失败于 assembling，渲染器不被调用。"""
    slot = asyncio.Semaphore(1)
    runtime = SimpleNamespace(settings=Settings(_env_file=None, overlay_max_seconds=120), store=SimpleNamespace(root=tmp_path),
                              overlays=SimpleNamespace(slot=slot, capacity=RenderCapacity(Settings(_env_file=None))), harness=SimpleNamespace(renderer="renderer"))
    data, sprite = fitted_case(composition_case)
    calls = []

    async def get_runtime():
        """提供唯一运行时。"""
        return runtime

    async def refuse(renderer, overlay, publications, directory):
        """记录预检时的名额与资产，然后报告放不下。"""
        calls.append((slot.locked(), list(publications), overlay.instances[0]["text"]))
        raise OverlayError("text_too_long", "文字过长：缩到最小字号仍无法完整显示，请缩短文字")

    async def render(*args):
        """预检失败后不应渲染。"""
        raise AssertionError("rendered after a failed fit")

    monkeypatch.setattr(remotion, "retime_source", lambda sprite: "timed source")
    monkeypatch.setattr(remotion, "sprite_runtime", get_runtime)
    monkeypatch.setattr(remotion, "environment_problem", lambda settings, *args, **kwargs: None)
    monkeypatch.setattr(remotion, "fit_texts", refuse)
    monkeypatch.setattr(remotion, "render_ims_overlay", render)
    with pytest.raises(CompositionError) as caught:
        await remotion.render("task", data, 10)
    assert calls == [(True, [sprite.sprite_id], "甲乙丙丁")]
    assert caught.value.error == {"code": "remotion_text_too_long", "message": "文字过长：缩到最小字号仍无法完整显示，请缩短文字", "stage": "assembling"}


# 972px 宽、自动换行的居中标题，字号就是 fontSize 参数。
WRAPPED_TITLE = """import React from "react";
import { AbsoluteFill } from "remotion";
export default function Title(props: { text: string; fontSize: number }) {
  return (
    <AbsoluteFill style={{ justifyContent: "center", alignItems: "center" }}>
      <div style={{ width: 972, textAlign: "center", fontSize: props.fontSize, lineHeight: 1.2, whiteSpace: "normal", wordBreak: "break-all", color: "#fff" }}>{props.text}</div>
    </AbsoluteFill>
  );
}
"""


# 场景：真实浏览器里，竖版字效（1080x1920）放进横版成片（1920x1080）时按 cover 缩放，只有中间约 607px 高的部分出现在视频里；
# 40 字标题在 128px 时有 6 行（约 922px 高），放得下整块画布却超出可见部分。预检测量合成真正运行的固定时钟源码，
# 把字号缩到可见部分放得下的最大值（5 行 × 1.2 × 字号 ≤ 607，约 100）。
@pytest.mark.skipif(not REAL_RENDER, reason="set IMV_TEST_RENDERER=1 for the real text fit")
def test_real_fit_measures_the_part_of_the_canvas_the_video_shows(composition_case, tmp_path):
    """标题字号落在 90～103。"""
    from server.remotion_templates.overlay_render import fit_texts
    from server.remotion_templates.renderer import Renderer
    from server.remotion_templates.settings import Settings

    data, sprite = fitted_case(composition_case, WRAPPED_TITLE, "测" * 40, font_size=128)
    data["output"] = {"width": 1920, "height": 1080, "fps": 30}
    overlay = remotion.plan(data, 120)
    configured = {field: Path(RENDER_PATHS[key]) for field, key in [("browser_executable", "IMV_BROWSER_EXECUTABLE"),
        ("font_regular", "IMV_FONT_REGULAR"), ("font_bold", "IMV_FONT_BOLD")] if RENDER_PATHS[key]}
    settings = Settings(_env_file=None, data_dir=tmp_path / "state", **configured)
    asyncio.run(fit_texts(Renderer(settings), overlay, {sprite.sprite_id: sprite}, tmp_path / "fit"))
    assert 90 <= overlay.instances[0]["config"]["fontSize"] <= 103


def multi_line_case(composition_case, *, dynamic=True, target="subtitle"):
    """两行字效（声明 lineStartFrames）配一组字幕：第一句三个切片、第二句一个切片，切片之间有空隙。"""
    from .conftest import published_sprite
    sprite = published_sprite()
    sprite.text_prop, sprite.keywords_prop = "text", "keywords"
    schema = json.loads(sprite.config_schema_json)
    schema["properties"]["lineStartFrames"] = {"type": "array", "items": {"type": "integer", "minimum": 0, "maximum": 3600},
                                               "minItems": 2, "maxItems": 2}
    if dynamic:
        schema["x-imv-dynamic-duration"] = True
    sprite.config_schema_json = json.dumps(schema)
    sprite.default_config_json = json.dumps({**json.loads(sprite.default_config_json), "text": "一\n二", "lineStartFrames": [0, 30]})
    data = case(composition_case, target)
    data["remotion"]["assets"] = {sprite.sprite_id: MessageToDict(sprite, preserving_proto_field_name=True)}
    data["remotion"]["placements"][0]["sprite_id"] = sprite.sprite_id
    segment = lambda index, text, keyword, start, end, group: {"segment_id": index, "text": text, "keyword": keyword, "start_time": start,
                                                              "end_time": end, "level": 1, "group_id": group}
    data["segmentation"]["segments"] = [
        segment(1, "甲乙，", "甲乙", 0, 1, [1, 3]), segment(2, "丙丁，", "丁", 1, 2, [2, 3]),
        segment(3, "戊己。", "", 2.5, 3.5, [3, 3]), segment(4, "庚辛。", "庚", 4, 5, [1, 1]),
    ]
    return data


def test_multi_line_subtitles_fill_lines_from_consecutive_cues_of_one_sentence(composition_case):
    """多行字效：同一句里每两个切片一组，第 i 行在第 i 个切片开始时出现，整组在最后一个切片结束时清空；换句时提前开始新组。"""
    result = remotion.plan(multi_line_case(composition_case), 120)
    assert [(item["start_frame"], item["duration_frames"]) for item in result.instances] == [(0, 60), (75, 30), (120, 30)]
    assert [item["config"]["text"] for item in result.instances] == ["甲乙\n丙丁", "戊己", "庚辛"]
    assert [item["config"]["lineStartFrames"] for item in result.instances] == [[0, 30], [0, 0], [0, 0]]
    assert [item["config"]["keywords"] for item in result.instances] == [["甲乙", "丁"], [], ["庚"]]
    # The fit measures each group once its last line is shown.
    assert [(item["text"], item["reveal_frame"]) for item in result.instances] == [("甲乙\n丙丁", 30), ("戊己", 0), ("庚辛", 0)]


@pytest.mark.parametrize("duration_ms, expected", [
    (8000, [(0, 60, "甲乙\n丙丁", [0, 30]), (75, 30, "戊己", [0, 0]), (120, 30, "庚辛", [0, 0])]),
    # The second line starts after the video ends: it is dropped and the group is one line.
    (900, [(0, 27, "甲乙", [0, 0])]),
    # The second line is cut by the end of the video, which also ends the group.
    (1500, [(0, 45, "甲乙\n丙丁", [0, 30])]),
])
def test_multi_line_text_slot_keeps_only_the_lines_inside_its_interval(composition_case, duration_ms, expected):
    """新字幕槽位按文字对象区间（字幕从 0 到成片结尾）裁剪：区间外开始的行丢弃，被截的组随区间结束。"""
    data = multi_line_case(composition_case)
    data["template"] = deepcopy(composition_case["template"])
    data["duration_ms"] = duration_ms
    data["remotion"]["placements"][0].update(text_target="subtitle", editor={})
    result = remotion.plan(data, 120)
    assert [(item["start_frame"], item["duration_frames"], item["config"]["text"], item["config"]["lineStartFrames"])
            for item in result.instances] == expected


def test_fixed_clock_multi_line_starts_follow_the_preview_clock(composition_case, monkeypatch):
    """固定时钟宿主接收真实行起点，随后在内部统一换算；排版预检同样保留真实帧。"""
    monkeypatch.setattr(remotion, "retime_source", lambda sprite: "timed source")
    result = remotion.plan(multi_line_case(composition_case, dynamic=False), 120)
    first = result.instances[0]
    assert first["config"]["lineStartFrames"] == [0, 30] and first["reveal_frame"] == 30 and first["code"] == "timed source"


@pytest.mark.parametrize("title, expected", [
    ("业务标题\n保留换行", "业务标题\n保留换行"),
    # Without a line break the whole title is the first line and the second line stays empty.
    ("业务标题", "业务标题"),
    # Blank lines are skipped; lines beyond the effect's two join the last one with a space.
    ("上栏\n\n下栏\n多出", "上栏\n下栏 多出"),
])
def test_multi_line_title_splits_the_title_at_its_line_breaks(composition_case, title, expected):
    """多行字效绑定标题：按标题里的换行分行，所有行同时出现；没有换行时整段放第一行。"""
    data = multi_line_case(composition_case, target="title")
    data["request"] = {**data["request"], "title": title}
    item, = remotion.plan(data, 120).instances
    assert (item["config"]["text"], item["text"]) == (expected, expected)
    assert item["config"]["lineStartFrames"] == [0, 0] and item["reveal_frame"] == 0


def test_four_line_non_bilingual_title_keeps_all_four_lines(composition_case):
    """四行非双语字效绑定标题时，按换行精确映射到四行，不合并到第二行也不引入英文参数。"""
    data = multi_line_case(composition_case, target="title")
    sprite = next(iter(data["remotion"]["assets"].values()))
    schema = json.loads(sprite["config_schema_json"])
    schema["properties"]["lineStartFrames"].update(minItems=4, maxItems=4)
    sprite["config_schema_json"] = json.dumps(schema)
    sprite["default_config_json"] = json.dumps({
        **json.loads(sprite["default_config_json"]),
        "text": "一\n二\n三\n四",
        "lineStartFrames": [0, 0, 0, 0],
    })
    title = "翻身就两条路\n一个是干！一个是学！\n不会咱就学 有想法就干\n要么成功 要么成长"
    data["request"] = {**data["request"], "title": title}
    item, = remotion.plan(data, 120).instances
    assert (item["config"]["text"], item["text"]) == (title, title)
    assert item["config"]["lineStartFrames"] == [0, 0, 0, 0] and item["reveal_frame"] == 0


def bilingual_multi_line_case(composition_case):
    """中英双语各自绑定同一个双栏字效：中文按句分组两行，英文固定单行，英文内容取自译文。"""
    from .conftest import remotion_track

    data = multi_line_case(composition_case)
    data["template"] = deepcopy(composition_case["template"])
    subtitle = next(track for track in data["template"]["tracks"] if track["target"] == "subtitle")
    data["template"]["tracks"].append({**deepcopy(subtitle), "id": "subtitle-en", "language": "en"})
    placement = data["remotion"]["placements"][0]
    for language in ("zh", "en"):
        data["template"]["tracks"].append(remotion_track(f"effect-{language}", sprite_id=placement["sprite_id"],
                                                         text_target="subtitle", language=language))
    data["remotion"]["placements"] = [{**deepcopy(placement), "id": f"text-{language}", "text_target": "subtitle",
                                       "language": language, "editor": {}} for language in ("zh", "en")]
    data["segmentation"].update(title_en="Business title", title_keyword_en="")
    for item, text in zip(data["segmentation"]["segments"], ["Don't stop!", "Keep going.", "One more.", "Last line."]):
        item.update(text_en=text, keyword_en="")
    return data


def test_english_text_uses_only_the_upper_tier_of_a_two_tier_effect(composition_case):
    """英文标题和字幕固定单行：绑定的双栏字效只用上栏，中英双语因此不会出现中文两栏加英文两栏的四行。"""
    result = remotion.plan(bilingual_multi_line_case(composition_case), 120)
    # 中文仍按句两行一组，英文每个切片各占一行、不注入多行。
    assert [item["config"]["text"] for item in result.instances] == [
        "甲乙\n丙丁", "戊己", "庚辛", "Don't stop", "Keep going", "One more", "Last line"]
    english = result.instances[3:]
    assert [item["config"]["lineStartFrames"] for item in english] == [[0, 0]] * 4
    # 排版预检按单行测量，最后一行出现的帧不再有意义。
    assert all(item["one_line"] and "reveal_frame" not in item for item in english)


def test_english_title_with_a_line_break_stays_on_one_row(composition_case):
    """英文标题在双栏字效里也只占上栏：译文里的换行按空格合并，不把后面的行放进下栏。"""
    data = multi_line_case(composition_case, target="title")
    data["template"] = deepcopy(composition_case["template"])
    title = next(track for track in data["template"]["tracks"] if track["target"] == "title")
    data["template"]["tracks"].append({**deepcopy(title), "id": "title-en", "language": "en"})
    data["remotion"]["placements"][0].update(text_target="title", language="en", editor={})
    data["segmentation"].update(title_en="Lead line\nMain headline", title_keyword_en="")
    item, = remotion.plan(data, 120).instances
    assert (item["config"]["text"], item["text"]) == ("Lead line Main headline", "Lead line Main headline")
    assert item["config"]["lineStartFrames"] == [0, 0]
    assert item["one_line"] is True and "reveal_frame" not in item


def bilingual_sprite_case(composition_case, *, target="subtitle"):
    """双语字效（声明英文文字 `textEn`）绑定中文对象：同一句的中文与译文由同一个字效同时显示。"""
    data = multi_line_case(composition_case, target=target)
    sprite = next(iter(data["remotion"]["assets"].values()))
    schema = json.loads(sprite["config_schema_json"])
    schema["properties"]["textEn"] = {"type": "string", "minLength": 1, "maxLength": 100}
    sprite["config_schema_json"] = json.dumps(schema)
    defaults = {**json.loads(sprite["default_config_json"]), "text": "中文示例", "textEn": "English sample", "lineStartFrames": [0, 0]}
    sprite["default_config_json"] = json.dumps(defaults)
    data["segmentation"].update(title_en="Business title", title_keyword_en="")
    for item, text in zip(data["segmentation"]["segments"], ["Don't stop!", "Keep going.", "One more.", "Last line."]):
        item.update(text_en=text, keyword_en="")
    return data


@pytest.fixture
def translation_job(composition_case, composition_runtime, mocker):
    """从本单双语资产快照执行真实翻译和组装逻辑，只替换 SDK 回复。"""
    data = bilingual_sprite_case(composition_case)
    data["template"] = deepcopy(composition_case["template"])
    tracks = data["template"]["tracks"]
    tracks.extend([{**track, "id": track["target"] + "-en", "language": "en"}
                   for track in tracks if track["target"] in ("subtitle", "title")])
    data["remotion"]["placements"][0].update(text_target="subtitle", editor={})
    store.initialize_schema()
    record = store.create(data["request"], data["output"], prepared={
        "template": data["template"], "remotion": data["remotion"], "duration_ms": data["duration_ms"]})
    sdk = mocker.patch("server.segmentation.segmentation.OpenAI")
    client = sdk.return_value.__enter__.return_value
    return service.Job(composition_runtime, record, composition_runtime.settings), client.chat.completions.create


def translation_reply(*texts, title=None, keyword="", title_keyword=""):
    """模拟合并或单条模型回复，便于检查重译是否同步更新关键词。"""
    output = {"segments": [{"text_en": text, "keyword_en": keyword} for text in texts]}
    if title is not None:
        output.update(title_en=title, title_keyword_en=title_keyword)
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=json.dumps(output)))])


def add_translation_asset(job, maximum, **placement):
    """给测试任务增加一份具有独立英文长度上限的双语资产快照。"""
    saved = job.record["data"]["remotion"]
    sprite_id = str(uuid4())
    sprite = deepcopy(next(iter(saved["assets"].values())))
    schema = json.loads(sprite["config_schema_json"])
    schema["properties"]["textEn"]["maxLength"] = maximum
    defaults = {**json.loads(sprite["default_config_json"]), "textEn": "Sample"}
    sprite.update(sprite_id=sprite_id, config_schema_json=json.dumps(schema), default_config_json=json.dumps(defaults))
    saved["assets"][sprite_id] = sprite
    saved["placements"].append({"id": sprite_id, "sprite_id": sprite_id, **placement})


@pytest.mark.anyio
async def test_translation_retries_only_overlong_bilingual_cue(translation_job, composition_case, composition_logs):
    """复现清洗后 107/100 的单条超长；等于上限的相邻切片、标题、原文和时序不变，最终字效可组装。"""
    job, create = translation_job
    source = {"segments": composition_case["segments"], "title_keyword": "标题"}
    source["segments"][1].update(segment_id=29, keyword="戊己")
    original = deepcopy(source)
    overlong = "A" * 50 + ": " + "B" * 56
    boundary = "X" * 99 + "😀."
    create.side_effect = [translation_reply(boundary, overlong, title="Title"), translation_reply("Keep going!", keyword="Keep")]
    translated = await job.translate_texts(source, CompositionRequest.from_snapshot(job.record["data"]["request"]))
    first, retry = [call.kwargs["messages"] for call in create.call_args_list]
    assert "100" in first[0]["content"] and "100" in retry[0]["content"] and "精简" in retry[0]["content"]
    feedback = json.loads(retry[1]["content"])
    assert feedback["segments"] == [{"segment_id": 29, "text": "戊己庚辛。", "keyword": "戊己"}]
    assert feedback["previous_translation"] == overlong and "title" not in feedback
    assert source == original and translated["title_en"] == "Title"
    assert translated["segments"] == [
        {**original["segments"][0], "text_en": boundary, "keyword_en": ""},
        {**original["segments"][1], "text_en": "Keep going!", "keyword_en": "Keep"},
    ]
    overlay = remotion.plan({**job.record["data"], "segmentation": translated}, 120)
    assert [item["config"]["textEn"] for item in overlay.instances] == [boundary[:-1], "Keep going"]
    events = [row for row in composition_logs(job.record["task_id"]) if row["event"] == "length_exceeded"]
    assert [row["details"]["output"] for row in events] == [
        {"target": "subtitle", "segment_id": 29, "length": 107, "max_length": 100, "attempt": 1}]


@pytest.mark.anyio
async def test_independent_title_and_cue_retranslations(translation_job, composition_case):
    """标题与字幕取各自上限，多条超限逐条反馈，标题单独重译时保留分行和关键词。"""
    job, create = translation_job
    add_translation_asset(job, 12, text_target="title")
    create.side_effect = [
        translation_reply("X" * 101, "Y" * 102, title="Business title\nSecond line", title_keyword="title"),
        translation_reply("First sentence"), translation_reply("Second sentence"),
        translation_reply(title="Title\nLine", title_keyword="Title"),
    ]
    source = {"segments": composition_case["segments"], "title_keyword": "标题"}
    translated = await job.translate_texts(source, CompositionRequest.from_snapshot(job.record["data"]["request"]))
    first, *retries = [call.kwargs["messages"] for call in create.call_args_list]
    assert "100" in first[0]["content"] and "12" in first[0]["content"]
    requests = [json.loads(messages[1]["content"]) for messages in retries]
    assert [[s["segment_id"] for s in request["segments"]] for request in requests] == [[1], [2], []]
    assert requests[-1]["title"] == composition_case["request"]["title"] and requests[-1]["title_keyword"] == "标题"
    assert (translated["title_en"], translated["title_keyword_en"]) == ("Title\nLine", "Title")
    assert [s["text_en"] for s in translated["segments"]] == ["First sentence", "Second sentence"]
    overlay = remotion.plan({**job.record["data"], "segmentation": translated}, 120)
    assert [item["config"]["textEn"] for item in overlay.instances] == ["First sentence", "Second sentence", "Title Line"]


@pytest.mark.anyio
async def test_client_overlay_skips_bilingual_limits(translation_job, composition_case, mocker):
    """客户端已渲染透明视频时保留原翻译，不发字效上限、提前探测画面或重译。"""
    job, create = translation_job
    add_translation_asset(job, 8, text_target="title")
    job.record["data"]["request"]["overlayUrl"] = "https://cdn.example.com/client.webm"
    probe = mocker.patch.object(service.media, "video_duration", return_value=8.0)
    create.return_value = translation_reply("First", "X" * 101, title="Business title")
    request = CompositionRequest.from_snapshot(job.record["data"]["request"])
    translated = await job.translate_texts({"segments": composition_case["segments"]}, request)
    assert translated["segments"][1]["text_en"] == "X" * 101 and translated["title_en"] == "Business title"
    assert create.call_count == 1 and "个字符" not in create.call_args.kwargs["messages"][0]["content"]
    probe.assert_not_awaited()


@pytest.mark.anyio
@pytest.mark.parametrize("video_seconds, calls, expected", [(4.0009, 1, ["First"]), (5.0, 2, ["First", "Second"])])
async def test_translation_respects_avatar_cutoff_on_resume(translation_job, composition_case, mocker, video_seconds, calls, expected):
    """第二句占 4～6 秒，完全裁掉时不精简，跨界时精简整句；组装恢复复用同一次画面探测。"""
    from .conftest import remotion_track

    job, create = translation_job
    data = job.record["data"]
    placement = data["remotion"]["placements"][0]
    data["template"]["tracks"].append(remotion_track("text", sprite_id=placement["sprite_id"], text_target="subtitle"))
    # 测试资产的空源码在 Protobuf 序列化时省略，组装日志需要对应字段。
    data["remotion"]["assets"][placement["sprite_id"]]["tsx_code"] = ""
    data["output"] = job.settings.output()
    probe = mocker.patch.object(service.media, "video_duration", return_value=video_seconds)
    mocker.patch.object(remotion, "render", return_value=None)
    mocker.patch.object(service.ims.IMS, "storage_location", return_value="bucket.oss-cn-shanghai.aliyuncs.com")
    create.side_effect = [translation_reply("First", "X" * 101, title="Title"), translation_reply("Second")]
    source = {"segments": composition_case["segments"]}
    translated = await job.translate_texts(source, CompositionRequest.from_snapshot(data["request"]))
    assert create.call_count == calls
    assert [(s["start_time"], s["end_time"]) for s in translated["segments"]] == [(1, 3), (4, 6)]
    await job.save("assembling", segmentation=translated, matches=composition_case["matches"])
    resumed = service.Job(job.runtime, store.get(job.record["task_id"]), job.settings)
    await resumed.assemble()
    probe.assert_awaited_once()
    saved = resumed.record["data"]
    assert saved["duration_ms"] == int(video_seconds * 1000)
    assert len(saved["matches"]) == len(saved["segmentation"]["segments"]) == len(expected)
    assert [item["config"]["textEn"] for item in remotion.plan(saved, 120).instances] == expected


@pytest.mark.anyio
async def test_early_avatar_probe_keeps_media_failure(translation_job, composition_case, mocker):
    """提前探测失败保留媒体错误码，不再请求模型，也不误报翻译失败。"""
    job, create = translation_job
    failure = CompositionError("material_probe_failed", "无法读取素材视频的有效时长", "assembling")
    mocker.patch.object(service.media, "video_duration", side_effect=failure)
    with pytest.raises(CompositionError) as error:
        await job.translate_texts({"segments": composition_case["segments"]},
                                  CompositionRequest.from_snapshot(job.record["data"]["request"]))
    assert error.value.error == failure.error
    create.assert_not_called()


@pytest.mark.anyio
async def test_invisible_bilingual_title_does_not_constrain_translation(translation_job, composition_case, mocker):
    """四行标题恰在画面终点开始，译文既超长又少一行也不触发精简或组装错误。"""
    job, create = translation_job
    data = job.record["data"]
    data["remotion"] = grouped_bilingual_case(composition_case, target="title")["remotion"]
    data["remotion"]["placements"][0].update(text_target="title", editor={})
    mocker.patch.object(service.media, "video_duration", return_value=1.0)
    create.return_value = translation_reply("First", "Second", title="X" * 101)
    translated = await job.translate_texts({"segments": composition_case["segments"]}, CompositionRequest.from_snapshot(data["request"]))
    assert translated["title_en"] == "X" * 101 and create.call_count == 1
    assert remotion.plan({**data, "duration_ms": 1000, "segmentation": translated}, 120) is None


@pytest.mark.anyio
@pytest.mark.parametrize("compact, expected", [("One line\n  ", None), ("First\n  \nSecond", "First\nSecond")])
async def test_compact_bilingual_title_must_keep_paired_lines(translation_job, composition_case, compact, expected):
    """四行字效只按非空行配对。丢行时在翻译阶段失败，配对成功时保留两行进入组装。"""
    job, create = translation_job
    data = job.record["data"]
    data["remotion"] = grouped_bilingual_case(composition_case, target="title")["remotion"]
    data["remotion"]["placements"][0].update(text_target="title", editor={})
    create.side_effect = [translation_reply("First", "Second", title="X" * 50 + "\n" + "Y" * 50),
                          translation_reply(title=compact)]
    request = CompositionRequest.from_snapshot(data["request"])
    source = {"segments": composition_case["segments"]}
    if expected is None:
        with pytest.raises(CompositionError) as error:
            await job.translate_texts(source, request)
        assert error.value.error["code"] == "translation_failed" and "一一对应" in str(error.value.__cause__)
        assert "title_en" not in store.get(job.record["task_id"])["data"]["segmentation"]
    else:
        translated = await job.translate_texts(source, request)
        item, = remotion.plan({**data, "segmentation": translated}, 120).instances
        assert item["config"]["textEn"] == expected
    assert create.call_count == 2


@pytest.mark.anyio
async def test_invalid_compact_response_does_not_trigger_length_retry(translation_job, composition_case):
    """精简回复丢失切片时沿用原翻译校验，不能当成超长继续重试。"""
    job, create = translation_job
    create.side_effect = [translation_reply("X" * 101, "Second", title="Title"), translation_reply()]
    with pytest.raises(CompositionError) as error:
        await job.translate_texts({"segments": composition_case["segments"]},
                                  CompositionRequest.from_snapshot(job.record["data"]["request"]))
    assert error.value.error["code"] == "translation_failed"
    assert create.call_count == 2 and "一一对应" in str(error.value.__cause__)


@pytest.mark.anyio
@pytest.mark.parametrize("recover", [True, False])
async def test_translation_rechecks_each_retry_against_frozen_limit(translation_job, composition_case, recover):
    """历史资产上限取自封存 Schema；再次超限继续单条精简，耗尽后在翻译阶段失败，不截断或提交渲染。"""
    job, create = translation_job
    # 同一份字幕还被旧用途字效使用，不能只读取新槽位的 100 字符上限。
    add_translation_asset(job, 8, editor={"business_target": "subtitle"})
    create.side_effect = [translation_reply("First longer", "Second", title="Unaffected title"),
                          translation_reply("Still big"), translation_reply("It fits!" if recover else "Too long?")]
    source = {"segments": composition_case["segments"]}
    request = CompositionRequest.from_snapshot(job.record["data"]["request"])
    if recover:
        result = await job.translate_texts(source, request)
        assert [s["text_en"] for s in result["segments"]] == ["It fits!", "Second"]
        assert result["title_en"] == "Unaffected title"
    else:
        with pytest.raises(CompositionError) as error:
            await job.translate_texts(source, request)
        assert error.value.error == {"stage": "translation", "code": "translation_failed", "message": "英文翻译失败，请重试"}
        assert "textEn" in str(error.value.__cause__)
        assert store.get(job.record["task_id"])["data"]["segmentation"] == source
    assert create.call_count == 3
    assert [json.loads(call.kwargs["messages"][1]["content"])["previous_translation"]
            for call in create.call_args_list[1:]] == ["First longer", "Still big"]


def test_bilingual_sprite_shows_chinese_and_english_together_per_cue(composition_case):
    """双语字效：每条切片一个实例，上栏中文、下栏同一句的译文同时出现，不按行分组也不要求单行字号。"""
    result = remotion.plan(bilingual_sprite_case(composition_case), 120)
    assert [item["config"]["text"] for item in result.instances] == ["甲乙", "丙丁", "戊己", "庚辛"]
    assert [item["config"]["textEn"] for item in result.instances] == ["Don't stop", "Keep going", "One more", "Last line"]
    assert [item["config"]["lineStartFrames"] for item in result.instances] == [[0, 0]] * 4
    # 两种语言在同一个字效里上下叠放：关键词仍取自中文切片，不缩成单行、不朝任何方向展开。
    assert [item["config"]["keywords"] for item in result.instances] == [["甲乙"], ["丁"], [], ["庚"]]
    assert all("one_line" not in item and "grow" not in item and "reveal_frame" not in item for item in result.instances)


def test_bilingual_sprite_shows_one_translation_for_legacy_parts(composition_case):
    """历史短句只有整条切片的一份译文：按原切片整体显示一次，独立切片仍使用自己的译文。"""
    data = bilingual_sprite_case(composition_case)
    data["segmentation"]["segments"] = [{
        "segment_id": 1, "text": "甲乙，丙丁。", "keyword": "", "text_en": "One sentence", "keyword_en": "",
        "start_time": 0, "end_time": 2, "level": 1, "group_id": [1, 1], "subtitle_parts": [
            {"text": "甲乙", "start_time": 0, "end_time": 1}, {"text": "丙丁", "start_time": 1, "end_time": 2},
        ],
    }, {
        "segment_id": 2, "text": "戊己。", "keyword": "", "text_en": "Next sentence", "keyword_en": "",
        "start_time": 2, "end_time": 3, "level": 1, "group_id": [2, 2],
    }]
    result = remotion.plan(data, 120)
    assert [(item["config"]["text"], item["config"]["textEn"]) for item in result.instances] == [
        ("甲乙丙丁", "One sentence"), ("戊己", "Next sentence")]


def test_bilingual_sprite_is_not_shown_twice_with_an_english_effect(composition_case):
    """双语字效已显示英文：绑定英文对象的另一个字效不再渲染，否则英文会出现两次。"""
    from .conftest import remotion_track

    data = bilingual_sprite_case(composition_case)
    data["template"] = deepcopy(composition_case["template"])
    subtitle = next(track for track in data["template"]["tracks"] if track["target"] == "subtitle")
    data["template"]["tracks"].append({**deepcopy(subtitle), "id": "subtitle-en", "language": "en"})
    placement = data["remotion"]["placements"][0]
    for language in ("zh", "en"):
        data["template"]["tracks"].append(remotion_track(f"effect-{language}", sprite_id=placement["sprite_id"],
                                                         text_target="subtitle", language=language))
    data["remotion"]["placements"] = [{**deepcopy(placement), "id": f"text-{language}", "text_target": "subtitle",
                                       "language": language, "editor": {}} for language in ("zh", "en")]
    result = remotion.plan(data, 120)
    assert [item["config"]["text"] for item in result.instances] == ["甲乙", "丙丁", "戊己", "庚辛"]


def test_bilingual_sprite_title_puts_the_translation_under_the_title(composition_case):
    """双语字效绑定标题：上栏中文标题、下栏它的英文译文，换行都按空格合并到各自一行。"""
    data = bilingual_sprite_case(composition_case, target="title")
    data["request"] = {**data["request"], "title": "业务标题\n保留换行"}
    data["segmentation"].update(title_en="Business title", title_keyword_en="")
    item, = remotion.plan(data, 120).instances
    assert (item["config"]["text"], item["config"]["textEn"]) == ("业务标题 保留换行", "Business title")
    assert item["config"]["lineStartFrames"] == [0, 0]
    assert "one_line" not in item and "reveal_frame" not in item


def test_bilingual_sprite_fails_without_the_english_translation(composition_case):
    """缺少译文时按内容错误终止，不能悄悄只显示中文。"""
    data = bilingual_sprite_case(composition_case)
    data["segmentation"]["segments"][1]["text_en"] = ""
    with pytest.raises(ContentError):
        remotion.plan(data, 120)


def grouped_bilingual_case(composition_case, *, target="subtitle"):
    """四行双栏双语资产：两组正文、译文及四个物理行起点，其他合成设置复用真实流程夹具。"""
    data = bilingual_sprite_case(composition_case, target=target)
    sprite = next(iter(data["remotion"]["assets"].values()))
    schema = json.loads(sprite["config_schema_json"])
    schema["properties"]["lineStartFrames"].update(minItems=4, maxItems=4)
    sprite["config_schema_json"] = json.dumps(schema)
    defaults = json.loads(sprite["default_config_json"])
    defaults.update(text="第一组\n第二组", textEn="First\nSecond", lineStartFrames=[0, 0, 0, 0])
    sprite["default_config_json"] = json.dumps(defaults)
    return data


def test_two_bilingual_groups_pair_translations_and_cue_times(composition_case):
    """连续切片组成上下两组；每组译文与原文同帧出现，换句或最后不足两组时不带旧示例。"""
    result = remotion.plan(grouped_bilingual_case(composition_case), 120)
    assert [item["config"]["text"] for item in result.instances] == ["甲乙\n丙丁", "戊己", "庚辛"]
    assert [item["config"]["textEn"] for item in result.instances] == ["Don't stop\nKeep going", "One more", "Last line"]
    first = result.instances[0]
    starts = first["config"]["lineStartFrames"]
    assert starts[0] == starts[1] == 0 and starts[2] == starts[3] > 0
    assert first["reveal_frame"] > 0 and "one_line" not in first


def test_bilingual_groups_respect_both_languages_length_limits(composition_case):
    """拼接译文超过契约长度时分组退回单组；不能因为中文较短就提交过长英文。"""
    data = grouped_bilingual_case(composition_case)
    sprite = next(iter(data["remotion"]["assets"].values()))
    schema = json.loads(sprite["config_schema_json"])
    schema["properties"]["textEn"]["maxLength"] = 14
    sprite["config_schema_json"] = json.dumps(schema)
    result = remotion.plan(data, 120)
    assert [item["config"]["textEn"] for item in result.instances] == ["Don't stop", "Keep going", "One more", "Last line"]


def test_bilingual_title_groups_keep_matching_line_breaks(composition_case):
    """标题中的两组原文与译文按换行一一对应；无法对应时明确失败，不省略整组文字。"""
    data = grouped_bilingual_case(composition_case, target="title")
    data["request"] = {**data["request"], "title": "第一组\n第二组"}
    data["segmentation"]["title_en"] = "First group\nSecond group"
    item, = remotion.plan(data, 120).instances
    assert (item["config"]["text"], item["config"]["textEn"], item["config"]["lineStartFrames"]) == ("第一组\n第二组", "First group\nSecond group", [0, 0, 0, 0])
    data["segmentation"]["title_en"] = "Only one translation"
    with pytest.raises(ContentError, match="一一对应"):
        remotion.plan(data, 120)


def test_single_line_subtitles_are_still_one_instance_per_cue(composition_case):
    """单行字效不分组：每个切片一个实例，不注入行起点（回归）。"""
    data = multi_line_case(composition_case)
    sprite = next(iter(data["remotion"]["assets"].values()))
    schema = json.loads(sprite["config_schema_json"])
    schema["properties"].pop("lineStartFrames")
    sprite["config_schema_json"] = json.dumps(schema)
    defaults = json.loads(sprite["default_config_json"])
    defaults.pop("lineStartFrames")
    sprite["default_config_json"] = json.dumps(defaults)
    result = remotion.plan(data, 120)
    assert [item["config"]["text"] for item in result.instances] == ["甲乙", "丙丁", "戊己", "庚辛"]
    assert all("lineStartFrames" not in item["config"] and "reveal_frame" not in item for item in result.instances)


def test_multi_line_groups_split_before_the_text_or_line_start_limits(composition_case):
    """同一句的两个切片单独都合规：拼起来超过资产文字上限（40 字），或第二行比组首晚 120 秒以上（行起点上限 3600 帧）时分成两组，不让合成失败。"""
    data = multi_line_case(composition_case)
    long = lambda index, char, start, group: {"segment_id": index, "text": char * 25, "keyword": "", "start_time": start,
                                               "end_time": start + 1, "level": 1, "group_id": group}
    data["segmentation"]["segments"] = [long(1, "甲", 0, [1, 2]), long(2, "乙", 1, [2, 2])]
    assert [item["config"]["text"] for item in remotion.plan(data, 120).instances] == ["甲" * 25, "乙" * 25]
    data = multi_line_case(composition_case)
    data["duration_ms"] = 200_000
    segment = lambda index, text, start, group: {"segment_id": index, "text": text, "keyword": "", "start_time": start,
                                                 "end_time": start + 1, "level": 1, "group_id": group}
    data["segmentation"]["segments"] = [segment(1, "开头", 0, [1, 2]), segment(2, "很久以后", 125, [2, 2])]
    result = remotion.plan(data, 400)
    assert [(item["start_frame"], item["config"]["text"]) for item in result.instances] == [(0, "开头"), (3750, "很久以后")]
