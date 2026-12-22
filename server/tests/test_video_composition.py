"""合成 API、持久化、编排与恢复测试；真实 SQLite 事务和本地模板，HTTP/ASR/IMS 全部隔离。

执行 uv run --locked pytest tests/test_video_composition*.py -v；不访问真实 MySQL 或付费云服务。
"""

import asyncio
from copy import deepcopy
from datetime import UTC, datetime, timedelta
import json
from threading import Event
from time import monotonic, sleep
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import event, select
from sqlalchemy.exc import OperationalError

from server.app import app
from server.video_composition import ims, service, store, zos
from server.video_composition.schema import CompositionRequest, MatchCallback
from .template_wire import post_template

BASE = "/api/v1/video-compositions"


@pytest.mark.parametrize("with_text", [True, False])
def test_material_voice_uses_order_and_full_audio(upstreams, client, composition_case, monkeypatch, with_text):
    """有声纯素材跨字幕空隙连续铺满音频，混排裁尾，文案缺省时仅提取标题词且从不匹配。"""
    seen = []

    async def duration(url, timeout):
        """仅探测两段实际使用的视频，保留原 URL 签名。"""
        seen.append(url)
        return 2.5 if len(seen) == 1 else 4

    monkeypatch.setattr(service.media, "video_duration", duration)
    monkeypatch.delenv("SEGMENT_MATCH_BASE_URL")
    request = {**composition_case["request"],
               "materials": [{"fileUrl": f"https://media.test/{index}?token=a%2Fb", "type": kind}
                             for index, kind in enumerate(("video", "image", "video", "video"))]}
    request["videoUrl"] = request["materials"][0]["fileUrl"]
    request.pop("text")
    if with_text:
        request["copy"] = composition_case["request"]["text"]
    # 没有正文但有标题时仍需要一次仅标题的关键词提取。
    response = client.post(BASE, json=request)
    assert response.status_code == 200
    task_id = response.json()["data"]
    result = finished(client, task_id)
    assert result["status"] == "succeeded", result
    data = store.get(task_id)["data"]
    clips = data["timeline"]["VideoTracks"][0]["VideoTrackClips"]
    assert [clip["MediaURL"] for clip in clips] == [item["fileUrl"] for item in request["materials"][:3]]
    assert [(clip["TimelineIn"], clip["TimelineOut"]) for clip in clips] == [(0, 2.5), (2.5, 5.5), (5.5, 8)]
    assert clips[1]["Duration"] == 3 and clips[2]["In"] == 0 and clips[2]["Out"] == 2.5
    assert all(clip["AdaptMode"] == "Contain" for clip in clips)
    assert all({"Type": "Volume", "Gain": 0} in clip["Effects"] for clip in (clips[0], clips[2]))
    assert seen == [request["materials"][i]["fileUrl"] for i in (0, 2)]
    assert data["material_durations"] == [2.5, 3, 4]
    assert data["timeline"]["AudioTracks"][0]["AudioTrackClips"][0]["TimelineOut"] == 8
    assert upstreams["asr_calls"] == 1 and upstreams["segment_calls"] == 1
    assert upstreams["posts"] == [] and upstreams["gets"] == [] and "match_request" not in data
    assert upstreams["audio_probes"] == []
    assert len(data["timeline"]["SubtitleTracks"]) == (3 if with_text else 2)
    assert "copy" not in data["request"] and data["request"]["compositionMode"] == "materials_voice"


@pytest.mark.parametrize("video_field", ["videoUrl", "video_url"])
@pytest.mark.parametrize("voiced", [False, True])
def test_empty_video_url_accepts_material_modes(upstreams, client, composition_case, video_field, voiced):
    """空视频地址按 null 受理两种素材模式，持久化后仍只使用传入素材，不触发匹配。"""
    request = {"styleId": composition_case["request"]["styleId"], video_field: "",
               "materials": [{"fileUrl": f"https://media.test/{i}.jpg", "type": "image"} for i in range(3)],
               "processRules": {"videoDuration": 8}}
    if voiced:
        request.update(copy=composition_case["request"]["text"], audioUrl=composition_case["request"]["audioUrl"])
    response = client.post(BASE, json=request)
    assert response.status_code == 200
    task_id = response.json()["data"]
    assert response.json() == {"code": 200, "message": "操作成功", "data": task_id}
    assert response.headers["Location"] == f"{BASE}/{task_id}"
    result = finished(client, task_id)
    assert result["status"] == "succeeded", result
    data = store.get(task_id)["data"]
    assert data["request"]["videoUrl"] is None
    assert data["request"]["compositionMode"] == ("materials_voice" if voiced else "materials_silent")
    assert data["raw_request"][video_field] == ""
    clips = data["timeline"]["VideoTracks"][0]["VideoTrackClips"]
    assert [clip["MediaURL"] for clip in clips] == [item["fileUrl"] for item in request["materials"]]
    assert clips[-1]["TimelineOut"] == 8
    assert upstreams["posts"] == upstreams["gets"] == []
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == int(voiced)


@pytest.mark.parametrize("patch", [
    {"text": "正文", "copy": "正文"}, {"text": "数字人", "copy": "素材字幕"},
    {"text": "正文", "audioUrl": None}, {"copy": "字幕", "audioUrl": None},
    {"text": "正文", "videoUrl": None}, {"copy": "字幕", "materials": []}, {"text": " ", "materials": []},
    {"text": "正文", "videoUrl": ""}, {"videoUrl": " "}, {"videoUrl": "not-a-url"},
    *[{field: value} for field in ("text", "copy") for value in (0, False, [], {}, "字" * 20001)],
])
def test_mode_parameter_errors_do_not_create_tasks(upstreams, client, composition_case, patch):
    """歧义文案、无配音文案、缺失本模式素材及非法文案或地址均在受理前返回 422，不调用上游。"""
    request = {**composition_case["request"], "text": None, "processRules": {"videoDuration": 8},
               "materials": [{"fileUrl": "https://media.test/a.jpg", "type": "image"}], **patch}
    response = client.post(BASE, json=request)
    assert response.status_code == 422
    assert response.json() == {"code": 422, "message": "请求参数无效", "data": None}
    assert store.pending([], 100) == []
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == 0
    assert upstreams["submits"] == upstreams["posts"] == []


@pytest.mark.anyio
@pytest.mark.parametrize("stage", ["queued", "assembling"])
@pytest.mark.parametrize("voiced", [False, True])
async def test_material_recovery_reads_saved_mode(upstreams, composition_case, composition_runtime, stage, voiced):
    """素材请求保留 videoUrl、copy 合并成 text 后，从数据库恢复仍顺序铺满，不能变成数字人匹配。"""
    store.initialize_schema()
    request = {**composition_case["request"], "text": None,
               "copy": composition_case["request"]["text"] if voiced else None,
               "audioUrl": composition_case["request"]["audioUrl"] if voiced else None,
               "materials": [{"fileUrl": f"https://media.test/{i}.jpg", "type": "image"} for i in range(3)],
               "processRules": {"videoDuration": 8}}
    record = await composition_runtime.accept(CompositionRequest.model_validate(request), "http://testserver", request)
    if stage == "assembling":
        await service.Job(composition_runtime, record, composition_runtime.settings).prepare()
    restored = store.get(record["task_id"])
    assert restored["stage"] == stage
    saved_request = restored["data"]["request"]
    assert saved_request["compositionMode"] == ("materials_voice" if voiced else "materials_silent")
    assert saved_request["text"] == request["copy"] and "copy" not in saved_request
    assert restored["data"]["raw_request"] == request
    await composition_runtime._execute(restored)
    saved = store.get(record["task_id"])
    assert saved["status"] == "succeeded", saved["data"].get("error")
    clips = saved["data"]["timeline"]["VideoTracks"][0]["VideoTrackClips"]
    assert [clip["MediaURL"] for clip in clips] == [item["fileUrl"] for item in request["materials"]]
    assert clips[-1]["TimelineOut"] == 8
    assert upstreams["posts"] == upstreams["gets"] == []
    assert upstreams["asr_calls"] == int(voiced) and upstreams["segment_calls"] == 1


@pytest.mark.parametrize("music", [False, True])
@pytest.mark.parametrize("keyword,expected_keyword", [("标题", "标题"), ("", ""), (123, "")])
def test_material_silent_extracts_title_without_asr(upstreams, client, composition_case, monkeypatch, music, keyword, expected_keyword):
    """无声只提一次标题词，非字符串按空词合成；保留长标题、动画、音乐和合法关键词样式。"""
    from unittest.mock import MagicMock
    from pydantic import SecretStr
    import server.asr.asr as asr_module
    from server.segmentation import segment as real_segment, segmentation

    monkeypatch.setattr(asr_module.settings, "dashscope_api_key", SecretStr(""))
    monkeypatch.delenv("SEGMENT_MATCH_BASE_URL")
    model = MagicMock()
    model.chat.completions.create.return_value = SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=json.dumps({"title_keyword": keyword})))])
    factory = MagicMock()
    factory.return_value.__enter__.return_value = model
    monkeypatch.setattr(segmentation, "OpenAI", factory)
    monkeypatch.setattr(service, "segment", real_segment)
    template = composition_case["template"]
    template["tracks"][1]["editor"].update(titleKeyword="长", titleKeywordBold=True)
    assert post_template(client, {key: template[key] for key in ("template_id", "name", "tracks", "effect_ids")}).status_code == 200
    request = {"styleId": composition_case["request"]["styleId"],
               "title": "长标题保留标点！\n" * 10, "processRules": {"videoDuration": 4.5},
               "materials": [{"fileUrl": f"https://media.test/{i}.jpg", "type": "image"} for i in range(3)],
               "packRules": {"backgroundMusic": {"audioSwitch": music, "audioUrl": "https://media.test/bgm.mp3"}},
               "callbackUrl": "https://notify.example.test/result"}
    response = client.post(BASE, json=request)
    assert response.status_code == 200
    task_id = response.json()["data"]
    result = finished(client, task_id)
    assert result["status"] == "succeeded", result
    data = store.get(task_id)["data"]
    timeline = data["timeline"]
    clips = timeline["VideoTracks"][0]["VideoTrackClips"]
    assert [(clip["TimelineIn"], clip["TimelineOut"]) for clip in clips] == [(0, 3), (3, 4.5)]
    assert [clip["Duration"] for clip in clips] == [3, 1.5]
    title = timeline["SubtitleTracks"][0]["SubtitleTrackClips"][0]
    expected = request["title"].replace("标题", r"{\b1}标题{\b0}", 1) if expected_keyword else request["title"]
    assert title["Content"] == expected and (title["TimelineIn"], title["TimelineOut"]) == (1, 3)
    assert title["AaiMotionIn"] == 0.5 and "AaiMotionInEffect" in title
    assert len(timeline["SubtitleTracks"]) == 2  # 标题和模板气泡，没有字幕。
    assert len(timeline["AudioTracks"]) == int(music)
    if music:
        assert timeline["AudioTracks"][0]["AudioTrackClips"][0]["LoopMode"] is True
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == 0
    model.chat.completions.create.assert_called_once()
    assert model.chat.completions.create.call_args.kwargs["messages"][1]["content"] == request["title"]
    assert factory.return_value.__exit__.call_count == 1
    assert upstreams["posts"] == upstreams["gets"] == []
    assert data["segmentation"] == {"title_keyword": expected_keyword} and "matches" not in data
    assert upstreams["audio_probes"] == []
    assert json.loads(upstreams["submits"][0]["timeline"]) == timeline
    assert data["request"]["compositionMode"] == "materials_silent"
    assert notified(task_id)["data"]["notification_status"] == "sent"
    assert upstreams["notifications"][0]["body"]["videoUrl"] == result["result"]["videoUrl"]


@pytest.mark.parametrize("duration,status", [(True, 422), (False, 422), ("10.5", 422), (6, 200), (10.5, 200)])
def test_material_silent_duration_requires_json_number(upstreams, client, composition_case, duration, status):
    """时长只接受数字；布尔值和数字字符串不创建任务，整数与小数按原时长合成。"""
    response = client.post(BASE, json={
        "styleId": composition_case["request"]["styleId"],
        "processRules": {"videoDuration": duration},
        "materials": [{"fileUrl": f"https://media.test/{i}.jpg", "type": "image"} for i in range(4)],
    })
    assert response.status_code == status
    if status == 422:
        assert response.json() == {"code": 422, "message": "请求参数无效", "data": None}
        assert store.pending([], 100) == [] and upstreams["submits"] == []
        return
    task_id = response.json()["data"]
    result = finished(client, task_id)
    assert result["status"] == "succeeded", result
    data = store.get(task_id)["data"]
    assert data["request"]["processRules"]["videoDuration"] == duration
    assert data["timeline"]["VideoTracks"][0]["VideoTrackClips"][-1]["TimelineOut"] == duration


@pytest.mark.parametrize("title,status", [(None, 200), (" \n\t", 200), ("散养土鸡", 503)])
def test_silent_model_config_only_required_for_title(upstreams, client, composition_case, monkeypatch, title, status):
    """无标题不依赖模型配置；有标题缺配置时受理前报错，均不调用 ASR 或提交提词。"""
    monkeypatch.delenv("IMV_LLM_API_KEY")
    response = client.post(BASE, json={
        "styleId": composition_case["request"]["styleId"], "title": title,
        "processRules": {"videoDuration": 3}, "materials": [{"fileUrl": "https://media.test/a.jpg", "type": "image"}],
    })
    assert response.status_code == status
    if status == 200:
        task_id = response.json()["data"]
        assert finished(client, task_id)["status"] == "succeeded"
        assert "segmentation" not in store.get(task_id)["data"]
    else:
        assert store.pending([], 100) == [] and upstreams["submits"] == []
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == 0


@pytest.mark.parametrize("missing_tool", [True, False])
@pytest.mark.parametrize("mode", ["standard", "materials_silent"])
def test_material_probe_failures_do_not_render(upstreams, client, composition_case, monkeypatch, missing_tool, mode):
    """数字人与纯素材均要求 FFprobe；探测失败不提交 IMS，缺工具时不受理。"""
    from server.video_composition.errors import CompositionError

    async def failed_probe(*args):
        """模拟不可读取的媒体，错误摘要不携带源地址。"""
        raise CompositionError("material_probe_failed", "无法读取素材视频的有效时长", "assembling")

    monkeypatch.setattr(service.media, "video_duration", failed_probe)
    if missing_tool:
        monkeypatch.setattr(service.shutil, "which", lambda name: None if name == "ffprobe" else "ffmpeg")
    request = {"styleId": composition_case["request"]["styleId"],
               "processRules": {"videoDuration": 3},
               "materials": [{"fileUrl": "https://media.test/a.mp4?token=private", "type": "video"}]}
    if mode == "standard":
        request = composition_case["request"]
    response = client.post(BASE, json=request)
    if missing_tool:
        assert response.status_code == 503 and store.pending([], 10) == []
    else:
        assert response.status_code == 200
        result = finished(client, response.json()["data"])
        assert result["error"]["code"] == "material_probe_failed" and result["status"] == "failed"
        assert "private" not in json.dumps(result)
    assert upstreams["submits"] == [] and upstreams["asr_calls"] == int(mode == "standard" and not missing_tool)


@pytest.mark.parametrize("kinds,expected_durations", [
    (["image"], [8.375]),
    (["image", "image"], [3, 5.375]),
    (["video", "image"], [2.5, 5.875]),
])
def test_material_voice_extends_last_image_to_audio_end(upstreams, client, composition_case, monkeypatch, kinds, expected_durations):
    """单图、多图和视频后接图不足时，只延长末图至含静音的小数秒配音终点，不召回素材。"""
    seen = []

    async def duration(url, timeout):
        """混排场景只探测视频，图片不读取远端媒体。"""
        seen.append(url)
        return 2.5

    monkeypatch.setattr(service.media, "video_duration", duration)
    upstreams["raw"]["properties"]["original_duration_in_milliseconds"] = 8375
    request = {"styleId": composition_case["request"]["styleId"], "videoUrl": "",
               "audioUrl": composition_case["request"]["audioUrl"], "copy": composition_case["request"]["text"],
               "materials": [{"fileUrl": f"https://media.test/{i}", "type": kind} for i, kind in enumerate(kinds)],
               "processRules": {"videoDuration": 1}}
    response = client.post(BASE, json=request)
    assert response.status_code == 200
    task_id = response.json()["data"]
    assert response.json() == {"code": 200, "message": "操作成功", "data": task_id}
    assert response.headers["Location"] == f"{BASE}/{task_id}"
    result = finished(client, task_id)
    assert result["status"] == "succeeded", result
    data = store.get(task_id)["data"]
    assert data["material_durations"] == expected_durations
    clips = data["timeline"]["VideoTracks"][0]["VideoTrackClips"]
    assert [clip["MediaURL"] for clip in clips] == [item["fileUrl"] for item in request["materials"]]
    assert clips[-1]["Type"] == "Image" and clips[-1]["Duration"] == expected_durations[-1]
    assert clips[-1]["TimelineOut"] == 8.375
    if len(clips) > 1:
        assert clips[0]["TimelineOut"] == clips[-1]["TimelineIn"] == expected_durations[0]
    assert data["timeline"]["AudioTracks"][0]["AudioTrackClips"][0]["TimelineOut"] == 8.375
    assert seen == [item["fileUrl"] for item in request["materials"] if item["type"] == "video"]
    assert upstreams["posts"] == upstreams["gets"] == [] and len(upstreams["submits"]) == 1


@pytest.mark.parametrize("empty_video", [False, True])
@pytest.mark.parametrize("voiced", [False, True])
def test_insufficient_materials_fail_asynchronously_and_notify(upstreams, client, composition_case, monkeypatch, voiced, empty_video):
    """有声末尾视频和无声图片不足仍先受理再失败通知，不提交 IMS，也不延长中间图片。"""
    async def duration(url, timeout):
        """隔离末尾视频探测，三秒视频与前图共六秒，不能覆盖八秒配音。"""
        return 3

    monkeypatch.setattr(service.media, "video_duration", duration)
    request = {"styleId": composition_case["request"]["styleId"],
               "videoUrl": "" if empty_video else composition_case["request"]["videoUrl"],
               "processRules": {"videoDuration": 6.5}, "callbackUrl": "https://notify.example.test/result",
               "materials": [{"fileUrl": "https://media.test/image.jpg", "type": "image"}]}
    if voiced:
        request.update(copy=composition_case["request"]["text"], audioUrl=composition_case["request"]["audioUrl"])
        request["materials"].append({"fileUrl": "https://media.test/last.mp4", "type": "video"})
    response = client.post(BASE, json=request)
    assert response.status_code == 200
    task_id = response.json()["data"]
    result = finished(client, task_id)
    assert result["status"] == "failed" and result["error"]["code"] == "materials_duration_insufficient"
    assert f"{6 if voiced else 3} 秒" in result["error"]["message"] and f"{8 if voiced else 6.5} 秒" in result["error"]["message"]
    assert notified(task_id)["data"]["notification_status"] == "sent"
    assert upstreams["notifications"][0]["body"]["errorMessage"] == result["error"]["message"]
    assert upstreams["submits"] == upstreams["posts"] == [] and upstreams["asr_calls"] == int(voiced)


@pytest.mark.anyio
@pytest.mark.parametrize("voiced", [False, True])
async def test_material_assembling_recovery_uses_saved_durations(upstreams, composition_case, composition_runtime, monkeypatch, voiced):
    """恢复复用视频探测或末图延长后的时长，不重复 ASR、匹配或探测，也不将末图重置为三秒。"""
    store.initialize_schema()

    async def forbidden(*args, **kwargs):
        """任何重复探测都表示恢复边界错误。"""
        pytest.fail("恢复不得重新探测已保存的素材")

    monkeypatch.setattr(service.media, "material_durations", forbidden)
    request = {"styleId": composition_case["request"]["styleId"],
               "processRules": {"videoDuration": 3}, "materials": [{"fileUrl": "https://media.test/a.mp4", "type": "video"}]}
    if voiced:
        request.update(audioUrl=composition_case["request"]["audioUrl"],
                       materials=[{"fileUrl": "https://media.test/a.jpg", "type": "image"}])
    record = store.create(request, composition_runtime.settings.output())
    record = store.advance(record, "assembling", template=composition_case["template"], duration_ms=8375 if voiced else 3000,
                           segmentation={"segments": []}, matches=[], material_durations=[8.375] if voiced else [5])
    await composition_runtime._execute(record)
    result = store.get(record["task_id"])
    assert result["status"] == "succeeded", result["data"].get("error")
    clip = result["data"]["timeline"]["VideoTracks"][0]["VideoTrackClips"][0]
    assert clip["TimelineOut"] == (8.375 if voiced else 3)
    assert clip["Duration" if voiced else "Out"] == (8.375 if voiced else 3)
    assert upstreams["posts"] == [] and upstreams["asr_calls"] == upstreams["segment_calls"] == 0


@pytest.mark.parametrize("materials", [None, [], [{"fileUrl": "https://media.example.test/asset.png", "type": "image"}]],
                         ids=["omitted", "empty", "candidates"])
def test_only_nonempty_materials_enable_matching(upstreams, client, composition_case, materials):
    """即使开启旧素材开关，缺省和空数组也只合成数字人，非空数组才匹配并插入素材。"""
    request = composition_case["request"]
    request["packRules"] = {"materialSwitch": True}
    if materials is None:
        request.pop("materials")
    else:
        request["materials"] = materials
    request["callbackUrl"] = "https://notify.example.test/result"
    asset_url = "https://media.example.test/asset.png"
    composition_case["matches"][0].update(matched_candidate_url=asset_url, matched_candidate_type="image")
    response = client.post(BASE, json=request)
    assert response.status_code == 200
    task_id = response.json()["data"]
    result = finished(client, task_id)
    assert result["status"] == "succeeded"
    saved = notified(task_id)["data"]
    assert saved["notification_status"] == "sent"
    assert saved["raw_request"] == request
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == len(upstreams["submits"]) == 1
    assert upstreams["gets"] == []
    assert upstreams["audio_probes"] == ([request["audioUrl"]] if materials else [])
    timeline = saved["timeline"]
    clips = timeline["VideoTracks"][0]["VideoTrackClips"]
    if not materials:
        assert "materials" not in saved["request"]
        assert upstreams["posts"] == []
        assert not any(key.startswith("match_") for key in saved)
        assert len(clips) == 1 and clips[0]["MediaURL"] == request["videoUrl"]
        assert (clips[0]["In"], clips[0]["Out"], clips[0]["TimelineIn"], clips[0]["TimelineOut"]) == (0, 8, 0, 8)
    else:
        assert saved["request"]["materials"] == materials
        assert len(upstreams["posts"]) == 1
        assert clips[1]["MediaURL"] == asset_url
        assert upstreams["posts"][0]["asset_url_list"] == [{"file_url": asset_url, "type": "image"}]
    assert timeline["AudioTracks"][0]["AudioTrackClips"][0]["Out"] == 8
    subtitles = timeline["SubtitleTracks"][1]["SubtitleTrackClips"]
    assert [item["Content"] for item in subtitles] == ["甲乙丙丁", "戊己庚辛"]
    assert [(item["TimelineIn"], item["TimelineOut"]) for item in subtitles] == [(1, 3), (4, 6)]
    assert upstreams["zos_uploads"][0][1] == task_id
    assert result["result"]["videoUrl"].endswith(f"/imv/video_composition/{task_id}.mp4")
    assert upstreams["notifications"][0]["body"]["videoUrl"] == result["result"]["videoUrl"]


@pytest.mark.anyio
@pytest.mark.parametrize("requested", [None, 4, 100])
async def test_template_capacity_reaches_segmentation(upstreams, client, composition_case, composition_runtime, requested):
    """字幕上限只由模板计算并传给切片；旧调用方携带的手动上限忽略且不进入业务快照。"""
    template = composition_case["template"]
    subtitle = next(track for track in template["tracks"] if track["target"] == "subtitle")
    subtitle["editor"].update(subtitleSize=96, subtitleX=50, subtitleKeywordSize=0)
    assert post_template(client, {key: template[key] for key in ("template_id", "name", "tracks", "effect_ids")}).status_code == 200
    request = {**composition_case["request"], "processRules": {} if requested is None else {"subtitleMaxChars": requested}}
    record = await composition_runtime.accept(CompositionRequest.model_validate(request), "http://testserver")
    await service.Job(composition_runtime, record, composition_runtime.settings).prepare()
    assert upstreams["max_segment_chars"] == 9
    saved = store.get(record["task_id"])["data"]
    assert saved["max_segment_chars"] == 9
    assert "subtitleMaxChars" not in saved["request"]["processRules"]


@pytest.mark.anyio
async def test_recovery_reuses_saved_capacity(upstreams, composition_case, composition_runtime, composition_logs, monkeypatch):
    """已经保存单行容量的任务恢复准备阶段时沿用旧值，不再次计算或取新模板样式。"""
    store.initialize_schema()
    record = await composition_runtime.accept(CompositionRequest.model_validate(composition_case["request"]), "http://testserver")
    store.advance(record, "template", max_segment_chars=5)

    def unexpected(*args):
        raise AssertionError("不应重复计算")

    monkeypatch.setattr(service.subtitle_capacity, "calculate", unexpected)
    restored = store.get(record["task_id"])
    await service.Job(composition_runtime, restored, composition_runtime.settings).prepare()
    assert upstreams["max_segment_chars"] == 5
    reused, = [row for row in composition_logs(record["task_id"])
               if row["event"] == "step_reused" and row["stage"] == "subtitle_capacity"]
    assert reused["details"]["output"]["max_segment_chars"] == 5


@pytest.mark.anyio
@pytest.mark.parametrize("capacity", [8, 0, None])
async def test_remotion_capacity_precedes_paid_steps(upstreams, composition_case, composition_runtime, monkeypatch, capacity):
    """实测容量保存并传给切片；一字放不下或测量故障时 ASR/模型均不调用，隐藏 IMS 字号不回退。"""
    from google.protobuf.json_format import MessageToDict
    from server.video_composition.errors import CompositionError
    from .conftest import SPRITE_ID, published_sprite

    async def environment(data):
        """本例只检查编排顺序，不启动真实运行时。"""

    async def measured(task_id, data, placements):
        """模拟真实尺寸测量成功、零容量或浏览器故障。"""
        assert upstreams["asr_calls"] == upstreams["segment_calls"] == 0
        if capacity is None:
            raise CompositionError("subtitle_capacity_unavailable", "Remotion 字幕尺寸测量失败，请检查字效或稍后重试", "template")
        return [capacity]

    monkeypatch.setattr(service.remotion, "require_environment", environment)
    monkeypatch.setattr(service.subtitle_capacity, "remotion_capacities", measured)
    store.initialize_schema()
    record = await composition_runtime.accept(CompositionRequest.model_validate(composition_case["request"]), "http://testserver")
    record = store.advance(record, "template", template=composition_case["template"], remotion={
        "placements": [{"sprite_id": SPRITE_ID, "text_target": "subtitle"}],
        "assets": {SPRITE_ID: MessageToDict(published_sprite(), preserving_proto_field_name=True)},
    })
    job = service.Job(composition_runtime, record, composition_runtime.settings)
    if capacity:
        await job.prepare()
        assert upstreams["max_segment_chars"] == 6
        assert store.get(record["task_id"])["data"]["max_segment_chars"] == 6
    else:
        with pytest.raises(CompositionError) as failure:
            await job.prepare()
        assert failure.value.error["code"] == ("subtitle_capacity_too_small" if capacity == 0 else "subtitle_capacity_unavailable")
        assert failure.value.error["stage"] == "template"
        assert upstreams["asr_calls"] == upstreams["segment_calls"] == 0
        assert "max_segment_chars" not in store.get(record["task_id"])["data"]


@pytest.mark.anyio
async def test_empty_materials_legacy_worker_and_retry(composition_case, composition_runtime):
    """旧版进程按字段存在性判断匹配。执行快照省略空数组，幂等重试仍按原始 JSON 比对。"""
    store.initialize_schema()
    raw = {**composition_case["request"], "materials": [], "requestId": str(uuid4())}
    payload = CompositionRequest.model_validate(raw)
    first = await composition_runtime.accept_composition(payload, "http://testserver", raw)
    queued, = store.pending([], 1)
    restored = CompositionRequest.from_snapshot(queued["data"]["request"])
    assert "materials" not in restored.model_fields_set
    assert queued["data"]["raw_request"] == raw
    replay = await composition_runtime.accept_composition(payload, "http://testserver", raw)
    assert replay["task_id"] == first["task_id"]
    omitted = {key: value for key, value in raw.items() if key != "materials"}
    with pytest.raises(HTTPException) as conflict:
        await composition_runtime.accept_composition(CompositionRequest.model_validate(omitted), "http://testserver", omitted)
    assert conflict.value.status_code == 409


@pytest.mark.anyio
@pytest.mark.parametrize("stage", ["queued", "template", "assembling"])
@pytest.mark.parametrize("materials", [None, []], ids=["omitted", "empty"])
async def test_avatar_recovery_skips_matching(upstreams, composition_case, composition_runtime, stage, materials):
    """直接写入旧版快照，恢复缺省或空列表的口播时跳过匹配，已保存的切片不重复调用 ASR 或切片。"""
    store.initialize_schema()
    if materials is None:
        composition_case["request"].pop("materials")
    else:
        composition_case["request"]["materials"] = materials
    record = store.create({**composition_case["request"], "compositionMode": "standard"}, composition_runtime.settings.output())
    if stage == "template":
        store.advance(record, "template")
    elif stage == "assembling":
        await service.Job(composition_runtime, record, composition_runtime.settings).prepare()
    restored = store.get(record["task_id"])
    assert restored["stage"] == stage and restored["data"]["request"].get("materials") == materials
    await composition_runtime._execute(restored)
    saved = store.get(record["task_id"])
    assert saved["status"] == "succeeded"
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == len(upstreams["submits"]) == 1
    assert upstreams["posts"] == upstreams["gets"] == []
    assert len(saved["data"]["timeline"]["VideoTracks"][0]["VideoTrackClips"]) == 1


@pytest.mark.parametrize("mode", ["standard_materials", "standard_avatar", "materials_voice", "materials_silent"])
def test_null_background_music_disables_music(upstreams, client, composition_case, mode):
    """四种业务组合均接受 null 音乐，保存后组装不添加背景音乐轨道，有声组合保留配音。"""
    request = {**composition_case["request"], "packRules": {"backgroundMusic": None}}
    if mode == "standard_avatar":
        request.pop("materials")
    else:
        request["materials"] = [{"fileUrl": f"https://media.test/{i}.jpg", "type": "image"} for i in range(3)]
    if mode.startswith("materials_"):
        request.pop("videoUrl")
        script = request.pop("text")
        if mode == "materials_voice":
            request["copy"] = script
    if mode == "materials_silent":
        request.pop("audioUrl")
        request["processRules"] = {"videoDuration": 8}
    response = client.post(BASE, json=request)
    assert response.status_code == 200
    task_id = response.json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    data = store.get(task_id)["data"]
    assert data["request"]["packRules"]["backgroundMusic"] is None
    audio_clips = [clip for track in data["timeline"]["AudioTracks"] for clip in track["AudioTrackClips"]]
    assert [clip["MediaURL"] for clip in audio_clips] == ([] if mode == "materials_silent" else [request["audioUrl"]])


@pytest.mark.parametrize("mode", ["standard_materials", "standard_avatar", "standard_empty", "materials_voice", "materials_silent"])
def test_blank_match_address_only_blocks_matching(upstreams, client, composition_case, monkeypatch, mode):
    """匹配地址留空时，仅有非空候选列表的标准口播拒绝受理。"""
    monkeypatch.setenv("SEGMENT_MATCH_BASE_URL", "")
    request = dict(composition_case["request"])
    if mode == "standard_avatar":
        request.pop("materials")
    elif mode == "standard_empty":
        request["materials"] = []
    if mode.startswith("materials_"):
        request.pop("videoUrl")
        script = request.pop("text")
        if mode == "materials_voice":
            request["copy"] = script
        request["materials"] = [{"fileUrl": f"https://media.test/{i}.jpg", "type": "image"} for i in range(3)]
    if mode == "materials_silent":
        request.pop("audioUrl")
        request["processRules"] = {"videoDuration": 6}
    response = client.post(BASE, json=request)
    if mode == "standard_materials":
        assert response.status_code == 503 and store.pending([], 100) == []
        assert upstreams["submits"] == []
    else:
        assert response.status_code == 200
        result = finished(client, response.json()["data"])
        assert result["status"] == "succeeded", result
    assert upstreams["posts"] == upstreams["gets"] == []


@pytest.mark.parametrize("matched", [False, True])
@pytest.mark.parametrize("video_seconds", [102.833333, 102.96, 103.0])
def test_avatar_tail_cutoff_keeps_original_content_preparation(
    upstreams, client, composition_case, composition_logs, monkeypatch, matched, video_seconds,
):
    """复现 102.94 秒补尾越界；纯数字人与末尾素材均统一裁短，原 ASR 和匹配请求保持完整。"""
    upstreams["raw"]["properties"]["original_duration_in_milliseconds"] = 102960
    composition_case["segments"][-1].update(start_time=101.95, end_time=102.94)
    composition_case["matches"][-1].update(start_time=101.95, end_time=102.94)
    if matched:
        composition_case["matches"][-1].update(
            matched_candidate_url="https://media.example.test/tail.mp4", matched_candidate_type="video",
        )
    else:
        composition_case["request"].pop("materials")
    probes, overlays = [], []

    async def probe(url, timeout):
        """提供实际画面轨时长，记录探测只执行一次。"""
        probes.append(url)
        return video_seconds

    async def render(task_id, data, timeout, *, timeline, log=None):
        """确认叠加渲染接到与 IMS 相同的裁剪快照，不调用真实渲染器。"""
        overlays.append(deepcopy(data))
        return None

    monkeypatch.setattr(service.media, "video_duration", probe)
    monkeypatch.setattr(service.remotion, "render", render)
    response = client.post(BASE, json=composition_case["request"])
    assert response.status_code == 200
    task_id = response.json()["data"]
    result = finished(client, task_id)
    assert result["status"] == "succeeded", result
    data = store.get(task_id)["data"]
    duration_ms = min(102960, int(video_seconds * 1000))
    end = duration_ms / 1000
    assert data["duration_ms"] == overlays[0]["duration_ms"] == duration_ms
    assert data["segmentation"] == overlays[0]["segmentation"]
    assert probes == [composition_case["request"]["videoUrl"]]
    timeline = json.loads(upstreams["submits"][0]["timeline"])
    clips = timeline["VideoTracks"][0]["VideoTrackClips"]
    assert clips[-1]["TimelineOut"] == end
    assert all(clip["TimelineIn"] < end and clip["TimelineOut"] <= end for clip in clips)
    assert all(clip["In"] < video_seconds and clip["Out"] <= video_seconds for clip in clips
               if clip["MediaURL"] == composition_case["request"]["videoUrl"])
    assert timeline["AudioTracks"][0]["AudioTrackClips"][0]["Out"] == end
    assert data["segmentation"]["segments"][-1]["text"] == composition_case["segments"][-1]["text"]
    if matched:
        assert json.loads(upstreams["posts"][0]["llm"])["segments"] == composition_case["segments"]
        if video_seconds < 102.96:
            assert clips[-1]["MediaURL"] == "https://media.example.test/tail.mp4"
    else:
        assert upstreams["posts"] == []
    rows = composition_logs(task_id)
    outputs = {row["details"]["step"]: row["details"].get("output")
               for row in rows if row["event"] == "step_finished"}
    assert outputs["asr"]["properties"]["original_duration_in_milliseconds"] == 102960
    assert outputs["segmentation"]["segments"] == composition_case["segments"]
    assert outputs["duration_trim"]["duration_ms"] == duration_ms
    assert outputs["duration_trim"]["avatar_duration_ms"] == int(video_seconds * 1000)
    trim_input = next(row["details"]["input"] for row in rows
                      if row["event"] == "step_started" and row["stage"] == "duration_trim")
    assert trim_input["audio_duration_ms"] == 102960
    assert trim_input["segmentation"]["segments"] == composition_case["segments"]
    if duration_ms < 102960:
        assert outputs["duration_trim"]["segmentation"] == data["segmentation"]
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == 1


@pytest.mark.anyio
async def test_avatar_cutoff_recovery_preserves_bilingual_text_and_subtitle_parts(
    upstreams, composition_case, composition_runtime, monkeypatch,
):
    """保存裁尾后中断再恢复：不重复探测，删除末尾切片，跨界中英整句与旧字幕子段均保留。"""
    from server.video_composition.text_events import subtitle_events
    from server.video_composition.schema import Segment

    segments = deepcopy(composition_case["segments"])
    segments[-1].update(start_time=7.8, end_time=7.98, text_en="Keep the whole sentence.", keyword_en="whole",
                        subtitle_parts=[{"text": "戊己", "start_time": 7.8, "end_time": 7.9},
                                        {"text": "庚辛", "start_time": 7.9, "end_time": 7.98}])
    segments.append({**segments[0], "segment_id": 3, "start_time": 7.98, "end_time": 8.0})
    matches = [{key: item[key] for key in ("segment_id", "text", "start_time", "end_time")} for item in segments]
    store.initialize_schema()
    record = store.create(composition_case["request"], composition_runtime.settings.output())
    record = store.advance(record, "assembling", template=composition_case["template"], duration_ms=8000,
                           segmentation={"segments": segments}, matches=matches)

    async def probe(url, timeout):
        """模拟画面轨比配音短五十毫秒。"""
        return 7.9509

    async def interrupted(*args, **kwargs):
        """在已保存裁剪结果、尚未生成叠加视频时中断。"""
        raise RuntimeError("stop before overlay")

    monkeypatch.setattr(service.media, "video_duration", probe)
    original_render = service.remotion.render
    monkeypatch.setattr(service.remotion, "render", interrupted)
    with pytest.raises(RuntimeError, match="stop before overlay"):
        await service.Job(composition_runtime, record, composition_runtime.settings).assemble()
    saved = store.get(record["task_id"])
    assert saved["data"]["duration_ms"] == saved["data"]["avatar_duration_ms"] == 7950
    cropped = saved["data"]["segmentation"]["segments"]
    assert [item["segment_id"] for item in cropped] == [1, 2]
    assert cropped[-1] == {**segments[-2], "end_time": 7.95, "subtitle_parts": [
        segments[-2]["subtitle_parts"][0], {**segments[-2]["subtitle_parts"][1], "end_time": 7.95},
    ]}
    assert saved["data"]["matches"] == [matches[0], {**matches[1], "end_time": 7.95}]
    last = Segment.model_validate(cropped[-1])
    assert subtitle_events([last])[-1] == ("庚辛", "", 7.9, 7.95)
    assert subtitle_events([last], "en") == [("Keep the whole sentence", "whole", 7.8, 7.95)]
    assert record["data"]["duration_ms"] == 8000 and record["data"]["segmentation"]["segments"] == segments
    monkeypatch.setattr(service.media, "video_duration", lambda *args: pytest.fail("恢复不应再次探测"))
    monkeypatch.setattr(service.remotion, "render", original_render)
    await composition_runtime._execute(saved)
    assert store.get(record["task_id"])["status"] == "succeeded"
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == 0 and upstreams["posts"] == []


@pytest.fixture
def upstreams(monkeypatch, composition_settings, composition_case):
    """提供可控异步上游，默认完整成功；所有真实网络入口均由内存替身接管。"""
    release = Event()
    release.set()
    notification_release = Event()
    notification_release.set()
    playback_release = Event()
    playback_release.set()
    monkeypatch.setattr(service, "NOTIFICATION_RETRY_DELAYS", (0.01, 0.01, 0.01))
    state = {"asr_calls": 0, "segment_calls": 0, "posts": [], "gets": [], "submits": [], "renders": [],
             "release": release, "entered": Event(), "failure": None, "submit_errors": 0,
             "render_states": ["Success"], "playbacks": [], "callback": True, "query_status": "done",
             "notifications": [], "notification_code": 204, "notification_error": None, "http_clients": [],
             "notification_entered": Event(), "notification_release": notification_release,
             "playback_entered": Event(), "playback_release": playback_release, "playback_errors": 0,
             "zos_uploads": [], "audio_probes": [], "audio_probe": {"format": {"duration": "8.123456789"}}}
    raw = {"properties": {"original_duration_in_milliseconds": 8000}, "transcripts": [{"sentences": [{"words": [
        {"text": "甲乙丙丁。", "begin_time": 1000, "end_time": 3000},
        {"text": "戊己庚辛。", "begin_time": 4000, "end_time": 6000},
    ]}]}]}
    state["raw"] = raw

    async def audio_probe(url, timeout, *options):
        """隔离音频探测，保留调用记录与可控的 FFprobe 结果或异常。"""
        state["audio_probes"].append(url)
        assert url == composition_case["request"]["audioUrl"] and timeout > 0
        assert options == ("-show_entries", "format=duration")
        result = state["audio_probe"]
        if isinstance(result, BaseException):
            raise result
        return result

    async def transcribe(url, wait_seconds):
        """模拟原生 await，允许调用方在 ASR 等待期间并发查询本地任务。"""
        state["asr_calls"] += 1
        state["entered"].set()
        assert url == composition_case["request"]["audioUrl"] and wait_seconds > 0
        while not release.is_set():
            await asyncio.sleep(0.005)
        if state["failure"] == "asr":
            raise RuntimeError("private-key-should-never-appear")
        return raw

    def segment(body):
        """仅标题请求不带 ASR；完整切片仍检查 ASR 原对象直传，不使用 HTTP 回环。"""
        state["segment_calls"] += 1
        if state["failure"] == "segmentation":
            raise ValueError("private-key-should-never-appear")
        if "asr_result" not in body:
            assert set(body) == {"title"}
            return {"title_keyword": ""}
        assert body["asr_result"] is raw
        assert set(body) == {"title", "script", "asr_result", "max_segment_chars"}
        state["max_segment_chars"] = body["max_segment_chars"]
        return {"segments": deepcopy(composition_case["segments"]), "warnings": [{"code": "example-warning"}], "trace": {"example": True}}

    async def handle(request):
        """默认在提交响应前回调，覆盖回调早到与后台条件更新的竞争。"""
        if request.url.host == "notify.example.test":
            body = json.loads(request.content)
            saved = store.get(body["taskId"])
            state["notifications"].append({"url": str(request.url), "method": request.method,
                                           "headers": dict(request.headers), "body": body,
                                           "stored_status": saved["status"], "stored_stage": saved["stage"],
                                           "stored_notification": saved["data"].get("notification_status")})
            state["notification_entered"].set()
            while not notification_release.is_set():
                await asyncio.sleep(0.005)
            if state["notification_error"]:
                raise state["notification_error"]("private-notification-error")
            codes = state.get("notification_codes")
            code = codes.pop(0) if codes else state["notification_code"]
            return httpx.Response(code, headers={"Location": "https://notify.example.test/redirected"})
        if request.method == "POST":
            state["posts"].append(json.loads(request.content))
            if state["failure"] == "matching-post":
                raise httpx.ReadTimeout("private-key-should-never-appear")
            if state["callback"]:
                body = state["posts"][-1]
                callback_url = body["callback_url"]
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as receiver:
                    response = await receiver.post(callback_url, json={
                        "taskId": "upstream", "status": "failed" if state["failure"] == "matching" else "success",
                        "result": {"segments": deepcopy(composition_case["matches"])},
                    })
                assert response.status_code == 200
            if state["failure"] == "matching-response":
                raise httpx.ReadTimeout("response lost after callback")
            return httpx.Response(202, json={"taskId": "upstream", "status": "processing"})
        state["gets"].append(str(request.url))
        if state["failure"] == "query":
            return httpx.Response(503, json={})
        return httpx.Response(200, json={"task_id": "upstream", "task_type": "match",
                                        "status": "failed" if state["failure"] == "matching" else state["query_status"],
                                        "result": {"segments": deepcopy(composition_case["matches"])}})

    async def submit(body):
        """记录稳定 token 和 payload，可模拟提交超时后第二次成功。"""
        state["submits"].append(deepcopy(body))
        if len(state["submits"]) <= state["submit_errors"]:
            raise httpx.ReadTimeout("unknown acceptance")
        return {"JobId": "ims-job"}

    async def get(job_id):
        """返回官方 IMS 层级与实际 Duration，不把预定输出地址当作已经成功。"""
        state["renders"].append(job_id)
        statuses = state["render_states"]
        status = statuses.pop(0) if len(statuses) > 1 else statuses[0]
        return {"MediaProducingJob": {"JobId": job_id, "Status": status, "Duration": state.get("render_duration", 8.02),
                                      "MediaId": "ims-media", "VodMediaId": "vod-media"}}

    async def storage_location():
        """模拟账号中已有的 VOD 存储，保持合成请求使用真实协议结构。"""
        if state["failure"] == "storage":
            raise ValueError("no VOD storage")
        return "test-vod.oss-cn-shanghai.aliyuncs.com"

    async def result_url(media_id):
        """可阻塞或暂时失败；每次返回不同签名，验证通知复用与 GET 刷新。"""
        state["playbacks"].append(media_id)
        state["playback_entered"].set()
        while not playback_release.is_set():
            await asyncio.sleep(0.005)
        if state["failure"] == "playback" or len(state["playbacks"]) <= state["playback_errors"]:
            raise ValueError("private-key-should-never-appear")
        return f"https://test-output.oss-cn-shanghai.aliyuncs.com/actual.mp4?Signature={len(state['playbacks'])}"

    def copy_video(source_url, task_id, settings, timeout, *, prefix="imv/video_composition", log=None):
        """模拟下载、公开读取校验与上传，保留源地址只供此步骤使用。"""
        state["zos_uploads"].append((source_url, task_id))
        assert settings.zos_bucket == "archives" and timeout > 0
        if state["failure"] == "zos":
            raise ValueError("private-key-should-never-appear")
        return f"{prefix}/{task_id}.mp4", f"https://archives.hangzhou7.zos.ctyun.cn/{prefix}/{task_id}.mp4"

    def http_client(**kwargs):
        """统一隔离素材与终态通知的 HTTP，并保留客户端以检查取消和超时后的关闭。"""
        client = httpx.AsyncClient(transport=httpx.MockTransport(handle), **kwargs)
        state["http_clients"].append(client)
        return client

    monkeypatch.setattr("server.asr.transcribe", transcribe)
    monkeypatch.setattr(service.media, "ffprobe_json", audio_probe)
    monkeypatch.setattr(service, "segment", segment)
    monkeypatch.setattr(service, "httpx", SimpleNamespace(AsyncClient=http_client))
    monkeypatch.setattr(ims, "IMS", lambda settings, **kwargs: SimpleNamespace(submit=submit, get=get, storage_location=storage_location, result_url=result_url))
    monkeypatch.setattr(zos, "copy_video", copy_video)
    return state


def finished(client, task_id, headers=None):
    """最多三十秒观察本地终态，留足慢 CI 落库余量，成功后立即返回。"""
    end = monotonic() + 30
    while monotonic() < end:
        response = client.get(f"{BASE}/{task_id}", headers=headers)
        assert response.status_code == 200
        data = response.json()
        if data["status"] in ("succeeded", "failed"):
            return data
        sleep(0.005)
    pytest.fail(f"任务未在测试预算内结束：{data}")


@pytest.mark.anyio
@pytest.mark.parametrize("scenario", ["fresh", "resume", "resume-before-save", "upload-failed", "disabled"])
@pytest.mark.parametrize("fill", ["gradient", "image"])
async def test_frame_mask_task_snapshot_and_recovery(upstreams, composition_case, composition_runtime, monkeypatch, scenario, fill):
    """真实 PNG 与任务恢复：URL 落库前中断允许同 key 覆盖，落库后复用，上传失败不提交 IMS。"""
    from threading import get_ident
    from PIL import Image
    from server.template import store as templates
    from server.template.schema import TemplateSave
    from server.video_composition import frame_mask

    store.initialize_schema()
    template = composition_case["template"]
    mask = {"top": {"enabled": scenario != "disabled", "height": 18.4, "color": "#112233",
                    "gradient": {"enabled": True, "endColor": "#aabbcc", "direction": "up", "range": 50}},
            "bottom": {"enabled": False, "height": 16.6, "color": "#445566"}}
    if fill == "image":
        from io import BytesIO
        payload = BytesIO()
        Image.new("RGBA", (90, 160), (255, 0, 0, 128)).save(payload, format="PNG")
        mask["top"]["imageId"] = "a" * 64
        monkeypatch.setattr(templates.images, "read_image", lambda image_id: payload.getvalue())

        def read_frozen_image(image_id):
            """合成必须读取冻结的旧图，不能读取模板后来更换的引用。"""
            assert image_id == "a" * 64
            return payload.getvalue()

        monkeypatch.setattr(frame_mask, "read_image", read_frozen_image)
    templates.save_template(TemplateSave.model_validate({
        **{key: template[key] for key in ("template_id", "name", "tracks", "effect_ids")}, "frame_mask": mask,
    }))
    calls = []
    loop_thread = get_ident()
    url = "https://media.test/frame-mask.png"

    def upload(files, settings, timeout):
        """只隔离外部存储；PNG 生成与线程调度使用生产实现。"""
        assert get_ident() != loop_thread
        assert settings.zos_bucket == "archives" and timeout > 0
        path, key, mime = files[0]
        with Image.open(path) as image:
            assert image.size == (1080, 1920)
            assert image.getpixel((0, 0)) == image.getpixel((0, 176)) == ((255, 0, 0, 128) if fill == "image" else (170, 187, 204, 255))
            assert image.getpixel((0, 352)) == ((255, 0, 0, 128) if fill == "image" else (17, 34, 51, 255))
            assert image.getpixel((0, 353)) == (0, 0, 0, 0)
        calls.append((key, path.read_bytes()))
        assert mime == "image/png"
        if scenario == "upload-failed":
            raise ValueError("测试上传失败")
        return [url]

    monkeypatch.setattr(frame_mask, "upload_public", upload)
    request = CompositionRequest.model_validate({
        "styleId": template["template_id"], "processRules": {"videoDuration": 8},
        "materials": [{"fileUrl": f"https://media.test/{index}.jpg", "type": "image"} for index in range(3)],
    })
    record = await composition_runtime.accept(request, "http://testserver")
    if scenario in ("resume", "resume-before-save"):
        job = service.Job(composition_runtime, record, composition_runtime.settings)
        await job.prepare()
        if fill == "image":
            templates.save_template(TemplateSave.model_validate({
                **{key: template[key] for key in ("template_id", "name", "tracks", "effect_ids")},
                "frame_mask": {**mask, "top": {**mask["top"], "imageId": "b" * 64}},
            }))
        if scenario == "resume":
            await job.save("assembling", frame_mask_url=url)
        else:
            advance = store.advance

            def interrupt_before_url_save(record, stage, **data):
                """上传已返回成功，在 URL 事务写入前中断，不进入普通业务失败处理。"""
                if "frame_mask_url" in data:
                    raise asyncio.CancelledError
                return advance(record, stage, **data)

            with monkeypatch.context() as interrupted:
                interrupted.setattr(store, "advance", interrupt_before_url_save)
                with pytest.raises(asyncio.CancelledError):
                    await job.assemble()
            assert len(calls) == 1 and upstreams["submits"] == []
        record = store.get(record["task_id"])
        if scenario == "resume-before-save":
            assert record["stage"] == "assembling" and record["status"] == "processing"
            assert "frame_mask_url" not in record["data"]
    await composition_runtime._execute(record)
    saved = store.get(record["task_id"])
    assert saved["data"]["template"]["frame_mask"] == mask
    assert len(calls) == (2 if scenario == "resume-before-save" else int(scenario in ("fresh", "upload-failed")))
    if scenario == "resume-before-save":
        assert calls[0] == calls[1]  # 恢复覆盖同 key、相同 PNG 字节，不另建对象。
        assert calls[0][0] == f"imv/video_composition/{record['task_id']}-mask.png"
    if scenario == "upload-failed":
        assert saved["status"] == "failed"
        assert upstreams["submits"] == []
    else:
        assert saved["status"] == "succeeded", saved["data"].get("error")
        assert saved["data"]["frame_mask_url"] == (None if scenario == "disabled" else url)
        assert len(upstreams["submits"]) == 1
        tracks = json.loads(upstreams["submits"][0]["timeline"])["VideoTracks"]
        assert len(tracks) == (1 if scenario == "disabled" else 2)
        if scenario != "disabled":
            assert tracks[1]["VideoTrackClips"][0]["MediaURL"] == url


@pytest.mark.parametrize("mode,title_on,subtitle_on", [
    ("standard", True, True), ("standard", False, False), ("standard", True, False),
    ("materials_voice", False, True), ("materials_silent", True, True),
])
def test_bilingual_translation_is_gated_and_does_not_change_matching(upstreams, client, composition_case, monkeypatch, mode, title_on, subtitle_on):
    """只翻译启用且有内容的英文，中文素材匹配保持原契约；三种合成模式都不使用预览示例。"""
    template = composition_case["template"]
    for role, enabled in (("title", title_on), ("subtitle", subtitle_on)):
        chinese = next(track for track in template["tracks"] if track["target"] == role)
        template["tracks"].append({**deepcopy(chinese), "id": f"{role}-en", "language": "en", "enabled": enabled})
    assert post_template(client, {key: template[key] for key in ("template_id", "name", "tracks", "effect_ids")}).status_code == 200
    calls = []

    def translate(result, *, title):
        """模拟已通过翻译函数校验的完整结果，记录一次合并调用。"""
        calls.append((deepcopy(result), title))
        translated = deepcopy(result)
        for item in translated["segments"]:
            item.update(text_en=f"Sentence {item['segment_id']}.", keyword_en="")
        if title:
            translated.update(title_en="Business title", title_keyword_en="")
        return translated

    monkeypatch.setattr(service, "translate", translate)
    request = deepcopy(composition_case["request"])
    if mode != "standard":
        request.update(videoUrl=None, materials=[{"fileUrl": f"https://media.test/{i}.jpg", "type": "image"} for i in range(3)], processRules={"videoDuration": 8})
        request["copy"] = request.pop("text") if mode == "materials_voice" else None
        if mode == "materials_silent":
            request.update(text=None, audioUrl=None)
    response = client.post(BASE, json=request)
    assert response.status_code == 200
    task_id = response.json()["data"]
    result = finished(client, task_id)
    assert result["status"] == "succeeded", result
    assert len(calls) == int(title_on or (subtitle_on and mode != "materials_silent"))
    if calls:
        assert calls[0][1] == (request["title"] if title_on else None)
        assert len(calls[0][0]["segments"]) == (2 if subtitle_on and mode != "materials_silent" else 0)
    data = store.get(task_id)["data"]
    texts = [clip["Content"] for row in data["timeline"]["SubtitleTracks"] for clip in row["SubtitleTrackClips"]]
    assert ("Business title" in texts) == title_on
    assert ("Sentence 1" in texts) == (subtitle_on and mode != "materials_silent")
    for posted in upstreams["posts"]:
        assert json.loads(posted["llm"])["segments"] == composition_case["segments"]


def test_bilingual_translation_failure_never_submits_ims(upstreams, client, composition_case, monkeypatch):
    """网络或内容校验失败都成为明确失败，既不启动匹配也不提交缺英文的成片。"""
    template = composition_case["template"]
    chinese = next(track for track in template["tracks"] if track["target"] == "subtitle")
    template["tracks"].append({**deepcopy(chinese), "id": "subtitle-en", "language": "en"})
    assert post_template(client, {key: template[key] for key in ("template_id", "name", "tracks", "effect_ids")}).status_code == 200

    def fail(*args, **kwargs):
        """已存在的 translate 会在模型缺少任一片段时抛错。"""
        raise RuntimeError("missing English segment")

    monkeypatch.setattr(service, "translate", fail)
    task_id = client.post(BASE, json=composition_case["request"]).json()["data"]
    result = finished(client, task_id)
    assert result["status"] == "failed"
    assert result["error"]["code"] == "translation_failed"
    assert upstreams["submits"] == upstreams["posts"] == []


@pytest.mark.anyio
async def test_bilingual_recovery_reuses_saved_translation(upstreams, composition_case, composition_runtime, monkeypatch):
    """重启后的组装只读已持久化的译文，不再调用翻译，也不回退模板示例。"""
    template = composition_case["template"]
    chinese = next(track for track in template["tracks"] if track["target"] == "title")
    template["tracks"].append({**deepcopy(chinese), "id": "title-en", "language": "en"})
    store.initialize_schema()
    record = store.create(composition_case["request"], composition_runtime.settings.output())
    record = store.advance(record, "assembling", template=template, duration_ms=8000,
                           segmentation={"segments": composition_case["segments"], "title_en": "Saved translation", "title_keyword_en": ""},
                           matches=composition_case["matches"])
    monkeypatch.setattr(service, "translate", lambda *args, **kwargs: pytest.fail("不应重放翻译"))
    await composition_runtime._execute(record)
    saved = store.get(record["task_id"])
    assert saved["status"] == "succeeded", saved["data"].get("error")
    assert "Saved translation" in [clip["Content"] for row in saved["data"]["timeline"]["SubtitleTracks"] for clip in row["SubtitleTrackClips"]]


@pytest.mark.parametrize("stage,delay", [("matching", 0.15), ("submitting", 5.1)])
def test_success_survives_slow_stage_persistence(upstreams, client, composition_case, monkeypatch, stage, delay):
    """正常流程容忍慢 CI 的落库回执，不因测试专用短期限失败或重复提交上游。"""
    advance = store.advance
    delayed = []

    def slow_advance(record, target, **data):
        """只延迟一次阶段初始化回执，真实 SQLite 事务、状态版本和服务时钟保持原样。"""
        updated = advance(record, target, **data)
        initial = "match_request" in data if stage == "matching" else "ims_request" in data
        if target == stage and initial:
            delayed.append(target)
            sleep(delay)
        return updated

    monkeypatch.setattr(store, "advance", slow_advance)
    response = client.post(BASE, json=composition_case["request"])
    assert response.status_code == 200
    result = finished(client, response.json()["data"])
    assert delayed == [stage]
    assert result["status"] == "succeeded" and result["error"] is None
    assert len(upstreams["posts"]) == len(upstreams["submits"]) == 1
    assert upstreams["gets"] == []


def test_async_acceptance_queries_and_persisted_success(upstreams, client, composition_case):
    """200 受理后可查询任务；新任务只在 ZOS 转存成功后返回固定链接。"""
    upstreams["release"].clear()
    try:
        response = client.post(BASE, json=composition_case["request"])
        assert response.status_code == 200
        task_id = response.json()["data"]
        assert response.json() == {"code": 200, "message": "操作成功", "data": task_id}
        assert response.headers["Location"] == f"{BASE}/{task_id}"
        assert store.get(task_id)["data"]["request"]["audioUrl"] == composition_case["request"]["audioUrl"]
        assert upstreams["entered"].wait(2)
        for _ in range(3):
            processing = client.get(f"{BASE}/{task_id}").json()
            assert processing["status"] == "processing" and processing["stage"] == "asr"
            assert processing["result"] is None and processing["error"] is None
        assert upstreams["asr_calls"] == 1 and upstreams["posts"] == []
    finally:
        upstreams["release"].set()
    result = finished(client, task_id)
    assert result["status"] == "succeeded" and result["stage"] == "completed"
    assert result["result"]["durationSeconds"] == 8.02 and result["error"] is None
    zos_url = f"https://archives.hangzhou7.zos.ctyun.cn/imv/video_composition/{task_id}.mp4"
    assert result["result"]["videoUrl"] == zos_url
    assert set(result) == {"taskId", "status", "stage", "result", "error", "createdAt", "updatedAt"}
    assert datetime.fromisoformat(result["createdAt"]).utcoffset() == timedelta(hours=8)
    snapshot = store.get(task_id)["data"]
    assert snapshot["template"]["tracks"][1]["editor"]["titleIn"] == "in/fade_in"
    assert snapshot["segmentation"]["warnings"] == [{"code": "example-warning"}]
    assert snapshot["ims_request"]["client_token"] == task_id
    assert snapshot["result"] == {"mediaId": "ims-media", "durationSeconds": 8.02, "videoUrl": zos_url}
    assert snapshot["zos_object_key"] == f"imv/video_composition/{task_id}.mp4"
    assert upstreams["zos_uploads"] == [("https://test-output.oss-cn-shanghai.aliyuncs.com/actual.mp4?Signature=1", task_id)]
    assert len(upstreams["submits"]) == 1
    assert upstreams["gets"] == []
    assert snapshot["match_request"]["callback_url"].startswith(f"http://testserver{BASE}/{task_id}/segment-match-callback?token=")
    before = deepcopy(upstreams["renders"])
    refreshed = client.get(f"{BASE}/{task_id}").json()
    assert upstreams["renders"] == before
    assert refreshed["result"]["videoUrl"] == result["result"]["videoUrl"]
    assert len(upstreams["playbacks"]) == 1
    assert store.get(task_id)["data"] == snapshot
    assert "test-secret" not in json.dumps(snapshot)


def test_zos_query_does_not_need_ims_playback(upstreams, client, composition_case):
    """ZOS 成片成功后 IMS 取址故障不影响 GET，也不重新提交合成。"""
    task_id = client.post(BASE, json=composition_case["request"]).json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    snapshot = store.get(task_id)
    upstreams["failure"] = "playback"
    response = client.get(f"{BASE}/{task_id}")
    assert response.status_code == 200 and response.json()["result"]["videoUrl"] == snapshot["data"]["result"]["videoUrl"]
    assert store.get(task_id) == snapshot and len(upstreams["submits"]) == 1
    assert len(upstreams["playbacks"]) == 1


def test_legacy_playback_refresh_failure_preserves_success(upstreams, client, composition_case, composition_settings, composition_logs):
    """旧成功记录刷新 IMS 地址，取址失败只影响 GET；新日志不把旧 IMS 结果当作 ZOS。"""
    record = store.create(composition_case["request"], composition_settings.output())
    record = store.advance(record, "completed", status="succeeded",
                           result={"mediaId": "ims-media", "durationSeconds": 8.02,
                                   "videoUrl": "https://media.example.test/old.mp4?Signature=old"})
    upstreams["failure"] = "playback"
    assert client.get(f"{BASE}/{record['task_id']}").status_code == 503
    upstreams["failure"] = None
    assert client.get(f"{BASE}/{record['task_id']}").json()["result"]["videoUrl"].endswith("Signature=2")
    from server.video_composition.execution_log import expand_columns
    saved = expand_columns(composition_logs(record["task_id"], raw=True)[0])
    assert not saved["zos"]["output"]
    refreshed = next(item for item in saved["ims"]["output"] if item["action"] == "response.response_ready")
    assert refreshed["data"]["videoUrl"].endswith("Signature=2")


def test_missing_zos_config_rejected_before_accept(upstreams, client, composition_case, monkeypatch):
    """缺少服务端 ZOS 密钥时不受理任务，也不启动 ASR 或云端步骤。"""
    monkeypatch.delenv("ZOS_SECRET_ACCESS_KEY")
    response = client.post(BASE, json=composition_case["request"])
    assert response.status_code == 503
    assert upstreams["asr_calls"] == 0 and store.pending([], 10) == []


def test_missing_ffmpeg_rejected_before_accept(upstreams, client, composition_case, monkeypatch):
    """缺少第 3 帧提取工具时不受理需要云端成本的新合成。"""
    monkeypatch.setattr(service.shutil, "which", lambda name: None)
    response = client.post(BASE, json=composition_case["request"])
    assert response.status_code == 503
    assert upstreams["asr_calls"] == 0 and store.pending([], 10) == []


@pytest.mark.parametrize("field,value", [
    ("styleId", "old-external-id"), ("audioUrl", "http://media.test/a"),
    ("videoUrl", "[视频](https://media.test/a)"), ("videoUrl", "https://user:pass@media.test/a"),
    ("materials", None),
    ("materials", [{"fileUrl": "https://media.test/a"}]),
    ("materials", [{"fileUrl": "https://media.test/a", "type": "audio"}]),
    ("packRules", {"backgroundMusic": {"audioSwitch": True}}),
    ("packRules", {"backgroundMusic": {"volume": -0.1}}),
    ("packRules", {"backgroundMusic": {"volume": 1.1}}),
])
def test_invalid_requests_are_not_accepted(client, composition_case, field, value):
    """Pydantic 拒绝非法必填字段、URL、候选和音乐范围，不留下假任务。"""
    response = client.post(BASE, json={**composition_case["request"], field: value})
    assert response.status_code == 422
    assert response.json() == {"code": 422, "message": "请求参数无效", "data": None}
    assert store.pending([], 100) == []


def test_missing_config_unknown_id_and_invalid_id(client, composition_case):
    """缺少合成配置返回 503 而非 200；查询无需云端配置且区分 404/422。"""
    assert client.post(BASE, json=composition_case["request"]).status_code == 503
    assert store.pending([], 100) == []
    assert client.get(f"{BASE}/{uuid4()}").status_code == 404
    assert client.get(f"{BASE}/bad-uuid").status_code == 422


@pytest.mark.parametrize("stage,expected", [
    ("asr", "asr"), ("segmentation", "segmentation"), ("matching", "matching"),
    ("matching-post", "matching"), ("storage", "assembling"), ("render", "rendering"),
])
def test_stage_failures_are_queryable_and_safe(upstreams, client, composition_case, composition_logs, stage, expected):
    """各阶段失败保留输入、错误与终态时间；公开查询仍为 200，且不泄漏原始错误。"""
    upstreams["failure"] = stage
    if stage == "render":
        upstreams["render_states"] = ["Failed"]
    accepted = client.post(BASE, json=composition_case["request"]).json()["data"]
    result = finished(client, accepted)
    assert result["status"] == "failed" and result["result"] is None
    assert result["error"]["stage"] == expected
    assert "private-key" not in json.dumps(result)
    assert len(upstreams["submits"]) == (1 if stage == "render" else 0)
    rows = composition_logs(accepted)
    assert rows[0]["event"] == "submitted" and rows[0]["details"]["input"]["text"] == composition_case["request"]["text"]
    terminal = next(row for row in rows if row["event"] == "task_finished")
    assert terminal["status"] == "failed" and terminal["task_finished_at"] >= terminal["task_created_at"]
    assert terminal["details"]["error"]["stage"] == expected
    if stage in ("asr", "segmentation"):
        assert any(row["event"] == "step_failed" and row["details"]["step"] == stage for row in rows)
    if stage == "matching-post":
        assert result["error"]["code"] == "matching_submission_unknown"
        assert len(upstreams["posts"]) == 1


def test_template_read_is_queryable_before_asr(upstreams, client, composition_case, monkeypatch):
    """阻塞模板读取时 GET 显示 template；模板快照落库后才显示 asr 并调用转写。"""
    entered, release = Event(), Event()
    read_template = service.get_template
    upstreams["release"].clear()

    def blocked_read(template_id):
        """用有界等待模拟慢模板读取，最终仍读取隔离数据库中的实际模板。"""
        entered.set()
        assert release.wait(5)
        return read_template(template_id)

    monkeypatch.setattr(service, "get_template", blocked_read)
    try:
        accepted = client.post(BASE, json=composition_case["request"])
        assert accepted.status_code == 200
        task_id = accepted.json()["data"]
        assert entered.wait(2)
        response = client.get(f"{BASE}/{task_id}")
        assert response.status_code == 200
        assert response.json()["status"] == "processing" and response.json()["stage"] == "template"
        assert response.json()["result"] is None and response.json()["error"] is None
        assert "template" not in store.get(task_id)["data"]
        assert upstreams["asr_calls"] == 0 and upstreams["posts"] == []
        release.set()
        assert upstreams["entered"].wait(2)
        assert client.get(f"{BASE}/{task_id}").json()["stage"] == "asr"
        assert store.get(task_id)["data"]["template"] == composition_case["template"]
    finally:
        release.set()
        upstreams["release"].set()
    assert finished(client, task_id)["status"] == "succeeded"


@pytest.mark.parametrize("error", [HTTPException(503, "private-error"), RuntimeError("private-error")])
def test_template_read_failure_does_not_start_asr(upstreams, client, composition_case, monkeypatch, error):
    """模板读取异常归属 template，错误安全落库，且不调用 ASR、切片或素材匹配。"""
    def failed_read(template_id):
        """模拟模板服务异常，不访问真实数据库或外部服务。"""
        raise error

    monkeypatch.setattr(service, "get_template", failed_read)
    accepted = client.post(BASE, json=composition_case["request"])
    assert accepted.status_code == 200
    result = finished(client, accepted.json()["data"])
    assert result["status"] == "failed" and result["stage"] == "failed"
    assert result["error"]["stage"] == "template" and result["error"]["code"] == "template_error"
    assert "private-error" not in json.dumps(result)
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == 0
    assert upstreams["posts"] == upstreams["submits"] == []


def test_template_snapshot_must_persist_before_asr(upstreams, client, composition_case, monkeypatch):
    """进入 ASR 的事务失败时停留在模板阶段归因，不在快照未落库时发起转写。"""
    advance = store.advance

    def fail_asr_transition(record, stage, **data):
        """仅拒绝两份模板快照的原子写入，允许保存失败终态。"""
        if stage == "template" and "template" in data:
            raise OperationalError("private SQL", {}, Exception("private connection"))
        return advance(record, stage, **data)

    monkeypatch.setattr(store, "advance", fail_asr_transition)
    task_id = client.post(BASE, json=composition_case["request"]).json()["data"]
    result = finished(client, task_id)
    assert result["status"] == "failed"
    assert result["error"]["stage"] == "template" and result["error"]["code"] == "storage_error"
    assert upstreams["asr_calls"] == 0 and upstreams["posts"] == upstreams["submits"] == []
    assert "template" not in store.get(task_id)["data"]


def test_missing_template_fails_before_asr(upstreams, client, composition_case):
    """合法但不存在的模板 UUID 在后台 template 阶段失败，不额外消耗 ASR。"""
    accepted = client.post(BASE, json={**composition_case["request"], "styleId": str(uuid4())}).json()["data"]
    result = finished(client, accepted)
    assert result["error"]["stage"] == "template" and result["error"]["code"] == "template_not_found"
    assert upstreams["asr_calls"] == 0


# 场景：模板含会渲染的 Remotion 摆放而主机缺少隔离渲染环境时，在模板阶段失败，不再先消耗 ASR 与切片模型。
def test_missing_render_environment_fails_before_paid_steps(upstreams, client, composition_case, monkeypatch):
    """快照落库后立即复核渲染环境；失败归因模板阶段，ASR、切片、匹配与 IMS 均未调用。"""
    from google.protobuf.json_format import MessageToDict
    from server.video_composition import remotion
    from .conftest import published_sprite

    sprite = published_sprite(kind=2)
    effects = {"revision": 1, "placements": [{"id": "filter", "sprite_id": sprite.sprite_id, "start": 0, "duration": 2, "editor": {}}],
               "assets": {sprite.sprite_id: MessageToDict(sprite, preserving_proto_field_name=True)}}
    async def snapshot(template):
        """固定一份滤镜快照，代替真实 MySQL 资产读取。"""
        return effects
    async def runtime():
        """只提供环境检查所需的配置。"""
        return SimpleNamespace(settings=SimpleNamespace())
    monkeypatch.setattr(remotion, "snapshot", snapshot)
    monkeypatch.setattr(remotion, "sprite_runtime", runtime)
    monkeypatch.setattr(remotion, "environment_problem", lambda settings: "bwrap")
    result = finished(client, client.post(BASE, json=composition_case["request"]).json()["data"])
    assert result["status"] == "failed"
    assert result["error"]["stage"] == "template" and result["error"]["code"] == "remotion_render_environment_unavailable"
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == 0
    assert upstreams["posts"] == upstreams["submits"] == []


def test_database_tracks_template_reaches_ims(upstreams, client, composition_case):
    """复现用户数据库配置：无顶层 editor，camelCase 样式与秒制轨道经真实读取进入 IMS。"""
    from server.template import store as template_store
    from server.template.schema import EffectTemplateEditor, effect_catalog

    ids = ["flower/CS0003-000002", "in/wave_in", "out/wave_out"]
    config = {
        "tracks": [{"id": "5da2edc2-38d4-48cd-acae-ff9814ca9485", "target": "title",
                    "start_mode": "seconds", "start": 1.7494356659142214, "duration": 1.0,
                    "editor": EffectTemplateEditor(subtitle="", bubble_text="", title_flower=ids[0],
                                                   title_in=ids[1], title_out=ids[2]).model_dump(by_alias=True)},
                   {"id": "fixed-subtitle", "target": "subtitle", "start_mode": "seconds", "start": 0, "duration": None,
                    "editor": EffectTemplateEditor(title="", bubble_text="").model_dump(by_alias=True)}],
        "effects": [effect_catalog()[key].model_dump(mode="json") for key in ids],
        "effect_ids": ids, "description": "", "transition_duration_seconds": 1.0,
    }
    with template_store.initialize_schema().begin() as connection:
        connection.execute(template_store.templates.update().where(
            template_store.templates.c.template_id == composition_case["request"]["styleId"],
        ).values(configuration=config))
    task_id = client.post(BASE, json=composition_case["request"]).json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    timeline = store.get(task_id)["data"]["timeline"]
    assert json.loads(upstreams["submits"][0]["timeline"]) == timeline
    track = timeline["SubtitleTracks"][0]
    title, = track["SubtitleTrackClips"]
    assert title["Content"] == composition_case["request"]["title"]
    assert (title["TimelineIn"], title["TimelineOut"]) == (52 / 30, 82 / 30)
    assert (title["FontSize"], title["X"], title["Y"]) == (40, 0.5, 0.08)
    assert title["EffectColorStyle"] == "CS0003-000002"
    assert (title["AaiMotionInEffect"], title["AaiMotionOutEffect"]) == ("wave_in", "wave_out")
    assert (title["AaiMotionIn"], title["AaiMotionOut"]) == (0.5, 0.5)
    assert "让每一帧" not in json.dumps(timeline, ensure_ascii=False)


@pytest.mark.parametrize("duration", [None, 0, -1, True, 8.5])
def test_missing_or_invalid_audio_duration_fails(upstreams, client, composition_case, duration):
    """不以末词/末段时间推测音频总长，缺失和非法毫秒总长停止切片。"""
    upstreams["raw"]["properties"]["original_duration_in_milliseconds"] = duration
    accepted = client.post(BASE, json=composition_case["request"]).json()["data"]
    result = finished(client, accepted)
    assert result["error"]["code"] == "audio_duration_missing" and upstreams["segment_calls"] == 0


def test_matching_uses_probed_audio_duration_without_rounding(upstreams, client, composition_case, composition_logs):
    """匹配保存探测浮点秒数及尾数，字幕与成片仍使用不同的 ASR 总长。"""
    accepted = client.post(BASE, json=composition_case["request"])
    assert accepted.status_code == 200
    task_id = accepted.json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    data = store.get(task_id)["data"]
    body, = upstreams["posts"]
    assert body == data["match_request"]
    assert type(body["audio_duration"]) is float and body["audio_duration"] == 8.123456789
    assert upstreams["audio_probes"] == [composition_case["request"]["audioUrl"]]
    assert data["duration_ms"] == 8000
    assert data["timeline"]["AudioTracks"][0]["AudioTrackClips"][0]["Out"] == 8
    assert json.loads(body["llm"])["segments"] == composition_case["segments"]
    logs = composition_logs(task_id)
    submitted = next(row["details"]["input"] for row in logs
                     if row["event"] == "step_started" and row["stage"] == "match_submit")
    assert submitted["audio_duration"] == body["audio_duration"]


@pytest.mark.parametrize("probe,error_type", [
    (TimeoutError(), "TimeoutError"),
    (OSError("音频无法读取"), "OSError"),
    (ValueError("FFprobe 退出码 1: https://media.test/a.wav?token=probe-secret"), "ValueError"),
    ({"format": {}}, "KeyError"),
    *[({"format": {"duration": value}}, "ValidationError") for value in ("N/A", "NaN", "Infinity", "0")],
])
def test_audio_probe_failure_omits_field_and_logs_reason(
    upstreams, client, composition_case, composition_logs, probe, error_type,
):
    """探测失败仍完成匹配与合成；落盘日志明确省略字段、根因并脱敏异常中的签名。"""
    upstreams["audio_probe"] = probe
    accepted = client.post(BASE, json=composition_case["request"])
    assert accepted.status_code == 200
    task_id = accepted.json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    body, = upstreams["posts"]
    assert "audio_duration" not in body and body == store.get(task_id)["data"]["match_request"]
    omitted, = [row for row in composition_logs(task_id) if row["event"] == "audio_duration_omitted"]
    assert omitted["stage"] == "matching" and omitted["status"] == "processing"
    output = omitted["details"]["output"]
    assert output["audio_duration_sent"] is False
    assert "segment_match 未传 audio_duration" in output["reason"]
    assert output["exceptions"][0]["type"] == error_type
    if isinstance(probe, OSError):
        assert output["exceptions"][0]["message"] == str(probe)
    assert "probe-secret" not in json.dumps(output, ensure_ascii=False)


@pytest.mark.parametrize("failures", [1, 10])
def test_ims_unknown_submission_reuses_token_with_finite_attempts(upstreams, client, composition_case, failures):
    """提交网络结果不明时只以同请求和同 token 重试一次，仍不明则明确失败。"""
    upstreams["submit_errors"] = failures
    accepted = client.post(BASE, json=composition_case["request"]).json()["data"]
    result = finished(client, accepted)
    assert len(upstreams["submits"]) == 2 and upstreams["submits"][0] == upstreams["submits"][1]
    assert result["status"] == ("succeeded" if failures == 1 else "failed")
    if failures > 1:
        assert result["error"]["code"] == "ims_submission_unknown" and upstreams["renders"] == []


def test_ims_pending_states_then_success(upstreams, client, composition_case):
    """Init/Queuing/Processing 继续查询，同一任务只提交一次。"""
    upstreams["render_states"] = ["Init", "Queuing", "Processing", "Success"]
    accepted = client.post(BASE, json=composition_case["request"]).json()["data"]
    assert finished(client, accepted)["status"] == "succeeded"
    assert len(upstreams["submits"]) == 1 and upstreams["renders"] == ["ims-job"] * 4


def test_store_failure_before_acceptance_returns_503(upstreams, client, composition_case, monkeypatch):
    """受理事务失败不返回 200，异常内容不回显连接或密钥。"""
    def fail(*args, **kwargs):
        """模拟数据库写入失败，不影响只读查询与其他 API。"""
        raise OperationalError("secret SQL", {}, Exception("secret connection"))

    monkeypatch.setattr(store, "create", fail)
    response = client.post(BASE, json=composition_case["request"])
    assert response.status_code == 503 and "secret" not in response.text
    assert upstreams["asr_calls"] == 0


@pytest.mark.anyio
async def test_template_stage_recovery_continues_to_completion(upstreams, composition_case, composition_settings, composition_runtime):
    """恢复 template 记录可重新只读模板，再执行一次 ASR、匹配和渲染，不将任务遗留处理中。"""
    store.initialize_schema()
    record = store.create(composition_case["request"], composition_settings.output(), "http://testserver")
    record = store.advance(record, "template")
    upstreams["callback"] = False
    await composition_runtime._execute(store.get(record["task_id"]))
    result = store.get(record["task_id"])
    assert result["status"] == "succeeded" and result["stage"] == "completed"
    assert result["data"]["template"] == composition_case["template"]
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == 1
    assert len(upstreams["posts"]) == len(upstreams["gets"]) == len(upstreams["submits"]) == 1


@pytest.mark.anyio
@pytest.mark.parametrize("stage", ["matching", "assembling", "submitting", "rendering", "asr", "segmentation", "translation"])
async def test_recovery_uses_saved_handles_and_payload(upstreams, composition_case, composition_settings, stage, composition_runtime):
    """恢复匹配/IMS 只查已存 ID；无副作用组装可重跑；无法恢复的成本阶段不重放。"""
    store.initialize_schema()
    record = store.create(composition_case["request"], composition_settings.output())
    timeline = {"VideoTracks": []}
    saved = dict(
        template=composition_case["template"], duration_ms=8000,
        segmentation={"segments": composition_case["segments"]}, matches=composition_case["matches"],
        match_request={"audio_duration": 8.123456789},
        match_id="upstream", match_url=f"{composition_settings.match_base_url}/api/v1/tasks/upstream",
        match_deadline=service.deadline(-1), ims_deadline=service.deadline(10), submit_attempts=1,
        ims_request=ims.submission(record["task_id"], timeline, composition_settings.output(), "test-vod.oss-cn-shanghai.aliyuncs.com"),
        ims_job_id="ims-job",
    )
    record = store.advance(record, stage, **saved)
    await composition_runtime._execute(record)
    result = store.get(record["task_id"])
    if stage in ("asr", "segmentation", "translation"):
        assert result["status"] == "failed" and result["data"]["error"]["code"] == "interrupted"
    else:
        assert result["status"] == "succeeded"
    assert upstreams["asr_calls"] == 0 and upstreams["posts"] == []
    assert upstreams["audio_probes"] == []
    assert result["data"]["match_request"] == saved["match_request"]
    assert len(upstreams["submits"]) == (1 if stage in ("matching", "assembling", "submitting") else 0)
    if stage == "submitting":
        assert upstreams["submits"][0] == saved["ims_request"]


@pytest.mark.anyio
@pytest.mark.parametrize("keyword_result,expected", [
    ({"title_keyword": "标题"}, r"业务{\b1}标题{\b0}" + "\n保留换行"),
    ({"title_keyword": ""}, "业务标题\n保留换行"),
    ({}, "业务标题\n保留换行"),
])
async def test_title_keyword_recovery_uses_snapshot(upstreams, composition_case, composition_runtime, keyword_result, expected):
    """恢复组装只消费已存标题词；旧快照缺失或空词不高亮，也不重跑切片。"""
    store.initialize_schema()
    composition_case["template"]["tracks"][1]["editor"].update(titleKeyword="业务", titleKeywordBold=True)
    record = store.create(composition_case["request"], composition_runtime.settings.output())
    record = store.advance(record, "assembling", template=composition_case["template"], duration_ms=8000,
                           segmentation={"segments": composition_case["segments"], **keyword_result}, matches=composition_case["matches"])
    await composition_runtime._execute(record)
    result = store.get(record["task_id"])
    assert result["status"] == "succeeded", result["data"].get("error")
    assert result["data"]["timeline"]["SubtitleTracks"][0]["SubtitleTrackClips"][0]["Content"] == expected
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == 0


@pytest.mark.anyio
async def test_shutdown_waits_for_real_threads_before_database_close(template_db):
    """取消 await 不代表线程结束；退出确实等数据库工作完成且不再继续下一步。"""
    runtime = service.Runtime()
    entered, release, completed = Event(), Event(), Event()

    def database_work():
        """在线程持有独立连接，并用有限屏障模拟尚未结束的事务。"""
        with template_db.connect() as connection:
            connection.execute(select(1))
            entered.set()
            assert release.wait(3)
        completed.set()

    waiting = asyncio.create_task(runtime.sync(database_work))
    try:
        async with asyncio.timeout(2):
            while not entered.is_set():
                await asyncio.sleep(0.005)
        waiting.cancel()
        await asyncio.gather(waiting, return_exceptions=True)
        closing = asyncio.create_task(runtime.close())
        await asyncio.sleep(0.01)
        assert not closing.done() and not completed.is_set()
        release.set()
        await asyncio.wait_for(closing, timeout=2)
        assert completed.is_set() and template_db.pool.checkedout() == 0
    finally:
        release.set()
        await runtime.close()


@pytest.mark.parametrize("callback", [True, False])
def test_remote_segmentation_response_reaches_render(upstreams, composition_case, client, callback):
    """回放 2026-09-14 远端真实 7 段 JSON，验证字段透传、回调/单次补查及后续渲染；外部服务全隔离。"""
    segments = [
        {"segment_id": 1, "group_id": [1, 1], "text": "一朝沐杏雨，一生念师恩。", "keyword": "", "level": 1, "start_time": 0.24, "end_time": 2.84},
        {"segment_id": 2, "group_id": [1, 3], "text": "香佰里火锅祝，", "keyword": "香佰里火锅", "level": 2, "start_time": 2.84, "end_time": 4.28},
        {"segment_id": 3, "group_id": [2, 3], "text": "所有辛勤的老师们，", "keyword": "老师们", "level": 2, "start_time": 4.28, "end_time": 5.92},
        {"segment_id": 4, "group_id": [3, 3], "text": "教师节快乐！三尺讲台育桃李，", "keyword": "三尺讲台", "level": 2, "start_time": 5.92, "end_time": 8.96},
        {"segment_id": 5, "group_id": [1, 1], "text": "辛苦了各位恩师！", "keyword": "恩师", "level": 2, "start_time": 8.96, "end_time": 10.44},
        {"segment_id": 6, "group_id": [1, 2], "text": "欢迎老师们来店里，", "keyword": "老师们", "level": 2, "start_time": 10.44, "end_time": 12.04},
        {"segment_id": 7, "group_id": [2, 2], "text": "热辣火锅暖心暖胃，好好放松一下。", "keyword": "火锅", "level": 2, "start_time": 12.04, "end_time": 15.08},
    ]
    composition_case["segments"] = segments
    composition_case["request"]["text"] = "".join(item["text"] for item in segments)
    composition_case["matches"] = [
        {key: item[key] for key in ("segment_id", "text", "start_time", "end_time")} for item in segments
    ]
    upstreams["raw"]["properties"]["original_duration_in_milliseconds"] = 15220
    upstreams.update(callback=callback, render_duration=15.22)
    accepted = client.post(BASE, json=composition_case["request"])
    assert accepted.status_code == 200
    task_id = accepted.json()["data"]
    result = finished(client, task_id)
    assert result["status"] == "succeeded" and result["result"]["durationSeconds"] == 15.22
    assert len(upstreams["posts"]) == len(upstreams["submits"]) == 1
    assert len(upstreams["gets"]) == (0 if callback else 1)
    assert upstreams["posts"][0]["asr"] == {}
    assert json.loads(upstreams["posts"][0]["llm"])["segments"] == segments
    snapshot = store.get(task_id)["data"]
    assert snapshot["segmentation"]["segments"] == segments
    timeline = json.loads(snapshot["ims_request"]["timeline"])
    title, subtitles, bubbles = [track["SubtitleTrackClips"] for track in timeline["SubtitleTracks"]]
    assert [(s["TimelineIn"], s["TimelineOut"]) for s in subtitles] == [
        (7 / 30, 85 / 30), (85 / 30, 128 / 30), (128 / 30, 178 / 30),
        (178 / 30, 269 / 30), (269 / 30, 313 / 30), (313 / 30, 361 / 30), (361 / 30, 452 / 30),
    ]
    assert [s["Content"] for s in subtitles] == [
        "一朝沐杏雨一生念师恩", "香佰里火锅祝", "所有辛勤的老师们",
        "教师节快乐三尺讲台育桃李", "辛苦了各位恩师", "欢迎老师们来店里",
        "热辣火锅暖心暖胃好好放松一下",
    ]
    assert [clip["Content"] for clip in bubbles] == [composition_case["template"]["tracks"][2]["editor"]["bubbleText"]]
    assert (title[0]["TimelineIn"], title[0]["TimelineOut"]) == (1, 3)
    assert timeline["VideoTracks"][0]["VideoTrackClips"][0]["TimelineOut"] == 15.22


@pytest.mark.parametrize("mode", ["matching", "avatar", "materials_voice"])
@pytest.mark.parametrize("title_keyword", ["标题", "", None])
def test_real_segmentation_with_model_stub(upstreams, composition_case, client, monkeypatch, mode, title_keyword):
    """真实切片将标题词保存并送至 IMS，空词不回退模板词，无标题时不提词；各有声路径一致。"""
    from unittest.mock import MagicMock
    from server.segmentation import segment as real_segment, segmentation

    request = composition_case["request"]
    if title_keyword is None:
        request.pop("title")
    if mode == "avatar":
        request.pop("materials")
    elif mode == "materials_voice":
        request["copy"] = request.pop("text")
        request.update(videoUrl=None, materials=[{"fileUrl": f"https://media.test/{i}.jpg", "type": "image"} for i in range(3)])
    template = composition_case["template"]
    template["tracks"][1]["editor"].update(titleKeyword="业务", titleKeywordBold=True)
    assert post_template(client, {key: template[key] for key in ("template_id", "name", "tracks", "effect_ids")}).status_code == 200
    keywords = {"keywords": {"1": "甲乙"}}
    if title_keyword is not None:
        keywords["title_keyword"] = title_keyword
    model = MagicMock()
    model.chat.completions.create.side_effect = [
        SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=json.dumps(keywords)))])]
    factory = MagicMock()
    factory.return_value.__enter__.return_value = model
    monkeypatch.setattr(segmentation, "OpenAI", factory)
    monkeypatch.setattr(segmentation.punctuation, "restore", lambda text, *, deadline: text)

    def cut(body):
        """按真实切片结果建立匹配替身响应，不复制切片算法作为预期值。"""
        assert body["title"] == request.get("title")
        result = real_segment(body)
        composition_case["matches"] = [
            {"segment_id": item["segment_id"], "text": item["text"], "start_time": item["start_time"],
             "end_time": item["end_time"], "matched_candidate_url": None}
            for item in result["segments"]
        ]
        return result

    monkeypatch.setattr(service, "segment", cut)
    task_id = client.post(BASE, json=request).json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    snapshot = store.get(task_id)["data"]
    assert snapshot["segmentation"]["trace"]["edit_cost"] == 0
    assert "".join(s["text"] for s in snapshot["segmentation"]["segments"]) == snapshot["request"]["text"]
    # CT-Punc 替身不新增标点，按原句号切开，关键词只请求一次。
    assert snapshot["segmentation"]["segments"] == [
        {"segment_id": 1, "text": "甲乙丙丁。", "start_time": 1, "end_time": 3,
         "keyword": "甲乙", "level": 2, "group_id": [1, 2]},
        {"segment_id": 2, "text": "戊己庚辛。", "start_time": 4, "end_time": 6,
         "keyword": "", "level": 1, "group_id": [2, 2]},
    ]
    if mode == "matching":
        assert json.loads(upstreams["posts"][0]["llm"])["segments"] == snapshot["segmentation"]["segments"]
    else:
        assert upstreams["posts"] == []
    subtitle_index = 0 if title_keyword is None else 1
    assert [clip["Content"] for clip in snapshot["timeline"]["SubtitleTracks"][subtitle_index]["SubtitleTrackClips"]] == [
        "甲乙丙丁", "戊己庚辛",
    ]
    if title_keyword is None:
        assert "title_keyword" not in snapshot["segmentation"]
        assert len(snapshot["timeline"]["SubtitleTracks"]) == 2
    else:
        assert snapshot["segmentation"]["title_keyword"] == title_keyword
        expected = r"业务{\b1}标题{\b0}" + "\n保留换行" if title_keyword else request["title"]
        assert snapshot["timeline"]["SubtitleTracks"][0]["SubtitleTrackClips"][0]["Content"] == expected
        messages = model.chat.completions.create.call_args.kwargs["messages"]
        assert json.loads(messages[1]["content"])["title"] == request["title"]
    assert json.loads(upstreams["submits"][0]["timeline"]) == snapshot["timeline"]
    assert model.chat.completions.create.call_count == 1 and factory.return_value.__exit__.call_count == 1


def test_template_changes_do_not_change_running_snapshot(upstreams, client, composition_case):
    """模板快照取得后，即使模板更新再删除，当前任务仍使用原样式。"""
    upstreams["release"].clear()
    try:
        task_id = client.post(BASE, json=composition_case["request"]).json()["data"]
        assert upstreams["entered"].wait(2)
        template_id = composition_case["request"]["styleId"]
        response = post_template(client, {
            "template_id": template_id, "name": "修改后的模板", "tracks": [{
                "id": "title", "target": "title", "start_mode": "seconds", "start": 0, "duration": None,
                "editor": {"title": "标题", "subtitle": "", "bubbleText": "", "titleIn": "in/blur_in"},
            }, {
                "id": "subtitle", "target": "subtitle", "start_mode": "seconds", "start": 0, "duration": None,
                "editor": {"title": "", "subtitle": "字幕", "bubbleText": ""},
            }],
            "effect_ids": ["in/blur_in"],
        })
        assert response.status_code == 200
        assert client.delete(f"/template/{template_id}").status_code == 204
    finally:
        upstreams["release"].set()
    assert finished(client, task_id)["status"] == "succeeded"
    assert store.get(task_id)["data"]["template"] == composition_case["template"]
    assert "fade_in" in upstreams["submits"][0]["timeline"] and "blur_in" not in upstreams["submits"][0]["timeline"]


@pytest.mark.parametrize("storage_delay", [0, 0.2])
def test_duplicate_post_creates_distinct_tasks_with_bounded_concurrency(upstreams, client, composition_case, monkeypatch, storage_delay):
    """重复 POST 独立排队并成功；第二项落库较慢也不应被无关的短匹配预算打断。"""
    monkeypatch.setenv("COMPOSITION_CONCURRENCY", "1")
    # 本用例验证并发而非超时；避免共享夹具的 100ms 预算依赖 CI 磁盘/调度速度。
    monkeypatch.setenv("COMPOSITION_MATCH_WAIT_SECONDS", "10")
    advance = store.advance

    def delayed_advance(record, stage, **data):
        """保留真实事务，仅模拟第二项保存匹配截止时间后数据库返回稍慢。"""
        updated = advance(record, stage, **data)
        if stage == "matching" and "match_request" in data and upstreams["asr_calls"] == 2:
            sleep(storage_delay)
        return updated

    monkeypatch.setattr(store, "advance", delayed_advance)
    upstreams["release"].clear()
    try:
        first = client.post(BASE, json=composition_case["request"]).json()["data"]
        assert upstreams["entered"].wait(2)
        second = client.post(BASE, json=composition_case["request"]).json()["data"]
        assert first != second
        assert client.get(f"{BASE}/{second}").json()["status"] == "queued"
        assert upstreams["asr_calls"] == 1
    finally:
        upstreams["release"].set()
    for task_id in (first, second):
        result = finished(client, task_id)
        assert result["status"] == "succeeded", result
    assert upstreams["asr_calls"] == len(upstreams["posts"]) == len(upstreams["submits"]) == 2


@pytest.mark.anyio
@pytest.mark.parametrize("stage,code", [("matching", "matching_submission_unknown"), ("rendering", "rendering_timeout")])
async def test_recovery_unknown_or_expired_never_reposts(upstreams, composition_settings, composition_case, stage, code, composition_runtime):
    """无匹配句柄和过期 IMS 查询都保留明确错误，不重新发起上游提交。"""
    store.initialize_schema()
    record = store.create(composition_case["request"], composition_settings.output())
    record = store.advance(record, stage, match_deadline=service.deadline(-1), ims_job_id="ims-job", ims_deadline=service.deadline(-1))
    await composition_runtime._execute(record)
    assert store.get(record["task_id"])["data"]["error"]["code"] == code
    assert upstreams["posts"] == upstreams["submits"] == upstreams["renders"] == []


@pytest.mark.anyio
async def test_database_transaction_rolls_back_and_no_cloud_submission(upstreams, composition_settings, composition_case, template_db, composition_runtime):
    """提交阶段事务失败时整次写入回滚，后台保存安全错误，禁止调用 IMS。"""
    store.initialize_schema()
    record = store.create(composition_case["request"], composition_settings.output())
    record = store.advance(record, "assembling", template=composition_case["template"], duration_ms=8000,
                           segmentation={"segments": composition_case["segments"]}, matches=composition_case["matches"])

    def reject_submission(connection, cursor, statement, parameters, context, executemany):
        """仅阻止 assembling 到 submitting 的 SQL 更新，不影响失败状态持久化。"""
        if statement.startswith("UPDATE video_compositions") and "submitting" in parameters:
            raise OperationalError(statement, {}, Exception("test-only SQL error"))

    event.listen(template_db, "before_cursor_execute", reject_submission)
    try:
        await composition_runtime._execute(record)
    finally:
        event.remove(template_db, "before_cursor_execute", reject_submission)
    final = store.get(record["task_id"])
    assert final["status"] == "failed" and final["data"]["error"]["code"] == "storage_error"
    assert "ims_request" not in final["data"] and upstreams["submits"] == []


@pytest.mark.anyio
async def test_lifespan_cancels_asr_and_recovers_as_interrupted(upstreams, composition_settings, composition_case, template_db):
    """真实应用关闭取消 ASR 后先收束再关连接，重启不重放已经开始的成本调用。"""
    from server import database

    upstreams["release"].clear()
    async with app.router.lifespan_context(app):
        runtime = app.state.video_composition
        record = await runtime.accept(CompositionRequest.model_validate(composition_case["request"]), "http://testserver")
        async with asyncio.timeout(2):
            while not upstreams["entered"].is_set():
                await asyncio.sleep(0.005)
    assert database._engine is None and not runtime.active and not runtime.threads
    assert upstreams["asr_calls"] == 1 and upstreams["posts"] == []
    database._engine = template_db
    async with app.router.lifespan_context(app):
        async with asyncio.timeout(2):
            while store.get(record["task_id"])["status"] != "failed":
                await asyncio.sleep(0.005)
        assert store.get(record["task_id"])["data"]["error"]["code"] == "interrupted"
    assert upstreams["asr_calls"] == 1


def waiting_match(task_id):
    """有界等待真实提交句柄落库，供手动回调测试使用；不访问外部服务。"""
    end = monotonic() + 2
    while monotonic() < end:
        record = store.get(task_id)
        if record["stage"] == "matching" and record["data"].get("match_id"):
            return record
        sleep(0.005)
    pytest.fail("匹配任务未在预算内完成提交")


@pytest.fixture
def pending_match(upstreams, client, composition_case, monkeypatch):
    """创建已提交、等待手动回调的真实任务，复用成功回调正文并隔离每个测试的修改。"""
    upstreams["callback"] = False
    monkeypatch.setenv("COMPOSITION_MATCH_WAIT_SECONDS", "10")
    accepted = client.post(BASE, json=composition_case["request"])
    assert accepted.status_code == 200
    record = waiting_match(accepted.json()["data"])
    body = {"taskId": "upstream", "status": "success", "result": {"segments": deepcopy(composition_case["matches"])}}
    return record, record["data"]["match_request"]["callback_url"], body


def test_callback_after_acceptance_advances_once(upstreams, client, pending_match):
    """提交后等待回调且不 GET；成功继续 IMS，重复成功和迟到失败不覆盖终态。"""
    record, url, body = pending_match
    task_id = record["task_id"]
    assert upstreams["gets"] == upstreams["submits"] == []
    assert client.post(url, json=body).json() == {"status": "ok"}
    assert finished(client, task_id)["status"] == "succeeded"
    snapshot = store.get(task_id)
    assert client.post(url, json=body).status_code == 200
    assert client.post(url, json={"taskId": "upstream", "status": "failed", "error": "private-error"}).status_code == 200
    assert store.get(task_id) == snapshot
    assert len(upstreams["posts"]) == len(upstreams["submits"]) == 1 and upstreams["gets"] == []
    assert "token" not in client.get(f"{BASE}/{task_id}").text


@pytest.mark.parametrize("case,status", [
    ("missing-token", 403), ("wrong-token", 403), ("unicode-token", 403), ("unknown-local", 404),
    ("wrong-upstream", 409), ("missing-result", 422), ("empty-result", 422), ("empty-segments", 422),
    ("bad-type", 422), ("wrong-text", 422), ("wrong-time", 422), ("missing-segment", 422),
    ("unknown-status", 422),
])
def test_invalid_callback_cannot_advance(upstreams, client, pending_match, case, status):
    """鉴权、上游身份和业务契约失败均返回明确状态，任务继续等待有效结果。"""
    record, url, body = pending_match
    task_id = record["task_id"]
    if case == "missing-token":
        url = url.split("?")[0]
    elif case in ("wrong-token", "unicode-token"):
        url = url.split("?")[0] + "?token=" + ("错误" if case == "unicode-token" else "wrong")
    elif case == "unknown-local":
        url = url.replace(task_id, str(uuid4()))
    elif case == "wrong-upstream":
        body["taskId"] = "wrong"
    elif case == "missing-result":
        del body["result"]
    elif case == "empty-result":
        body["result"] = {}
    elif case == "empty-segments":
        body["result"]["segments"] = []
    elif case == "bad-type":
        body["result"]["segments"][0].update(matched_candidate_url="https://media.test/a", matched_candidate_type="audio")
    elif case == "wrong-text":
        body["result"]["segments"][0]["text"] = "其他任务"
    elif case == "wrong-time":
        body["result"]["segments"][0]["end_time"] = 3.1
    elif case == "missing-segment":
        body["result"]["segments"].pop()
    else:
        body["status"] = "done"
    assert client.post(url, json=body).status_code == status
    assert store.get(task_id) == record and upstreams["gets"] == upstreams["submits"] == []


def test_callback_confirms_lost_submission_response(upstreams, client, composition_case):
    """POST 响应丢失但回调已落库时仍完成合成，不重提匹配也不补查。"""
    upstreams["failure"] = "matching-response"
    task_id = client.post(BASE, json=composition_case["request"]).json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    assert len(upstreams["posts"]) == len(upstreams["submits"]) == 1 and upstreams["gets"] == []


@pytest.mark.parametrize("query_status,failure,code", [
    ("done", None, None), ("queued", None, "matching_timeout"),
    ("running", None, "matching_timeout"), ("done", "query", "matching_unavailable"),
])
def test_callback_timeout_queries_once(upstreams, client, composition_case, monkeypatch, query_status, failure, code):
    """缺少回调时仅补查一次；成功继续合成，未完成/5xx 明确失败，迟到回调不重启任务。"""
    monkeypatch.setenv("COMPOSITION_MATCH_WAIT_SECONDS", "1")
    upstreams.update(callback=False, query_status=query_status, failure=failure)
    task_id = client.post(BASE, json=composition_case["request"]).json()["data"]
    result = finished(client, task_id)
    assert result["status"] == ("failed" if code else "succeeded")
    assert result["error"]["code"] == code if code else result["error"] is None
    assert len(upstreams["posts"]) == len(upstreams["gets"]) == 1
    assert len(upstreams["submits"]) == (0 if code else 1)
    snapshot = store.get(task_id)
    assert snapshot["data"]["match_query_started"] is True
    callback = {"taskId": "upstream", "status": "success", "result": {"segments": composition_case["matches"]}}
    assert client.post(snapshot["data"]["match_request"]["callback_url"], json=callback).status_code == 200
    assert store.get(task_id) == snapshot


@pytest.mark.anyio
@pytest.mark.parametrize("public_base", ["", "https://public.example.test/imv/"])
async def test_request_base_url_preserves_deployment_prefix(upstreams, composition_case, monkeypatch, public_base):
    """配置或请求中的部署前缀完整保留，生成的回调 URL 可接收结果并继续合成。"""
    upstreams["callback"] = False
    monkeypatch.setenv("COMPOSITION_PUBLIC_BASE_URL", public_base)
    monkeypatch.setenv("COMPOSITION_MATCH_WAIT_SECONDS", "10")
    expected = public_base.rstrip("/") or "https://composition.test/imv"
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, root_path="/imv"), base_url="https://composition.test/imv") as client:
            invalid = await client.post(BASE, json={})
            assert invalid.status_code == 422 and invalid.json() == {"code": 422, "message": "请求参数无效", "data": None}
            response = await client.post(BASE, json=composition_case["request"])
            assert response.status_code == 200
            task_id = response.json()["data"]
            async with asyncio.timeout(2):
                while not store.get(task_id)["data"].get("match_id"):
                    await asyncio.sleep(0.005)
            record = store.get(task_id)
            assert record["data"]["callback_base_url"] == expected
            url = record["data"]["match_request"]["callback_url"]
            assert url.startswith(f"{expected}{BASE}/{task_id}/segment-match-callback?token=")
            callback = {"taskId": "upstream", "status": "success", "result": {"segments": composition_case["matches"]}}
            assert (await client.post(url, json=callback)).status_code == 200
            async with asyncio.timeout(2):
                while store.get(task_id)["status"] != "succeeded":
                    await asyncio.sleep(0.005)
            assert len(upstreams["submits"]) == 1 and upstreams["gets"] == []


def test_callback_database_failure_is_retryable(client, pending_match, monkeypatch):
    """回调事务失败返回 503，重试成功后继续合成，不将未保存的结果确认成功。"""
    record, url, body = pending_match
    task_id = record["task_id"]
    original = store.advance

    def unavailable(*args, **kwargs):
        """模拟回调持久化不可用，不执行数据库变更。"""
        raise OperationalError("test SQL", {}, Exception("private-database-error"))

    monkeypatch.setattr(store, "advance", unavailable)
    response = client.post(url, json=body)
    assert response.status_code == 503 and "private-database-error" not in response.text
    assert store.get(task_id) == record
    monkeypatch.setattr(store, "advance", original)
    assert client.post(url, json=body).status_code == 200
    assert finished(client, task_id)["status"] == "succeeded"


@pytest.mark.anyio
@pytest.mark.parametrize("query_started", [False, True])
async def test_restart_keeps_deadline_and_queries_at_most_once(upstreams, composition_settings, composition_case, query_started):
    """取消等待再恢复沿用原截止时间；已开始补查的任务不重复 GET，未开始则只补查一次。"""
    store.initialize_schema()
    record = store.create(composition_case["request"], composition_settings.output())
    record = store.advance(record, "matching", template=composition_case["template"], duration_ms=8000,
                           segmentation={"segments": composition_case["segments"]}, match_id="upstream",
                           match_url=f"{composition_settings.match_base_url}/api/v1/tasks/upstream",
                           match_deadline=service.deadline(0.15), match_query_started=query_started)
    runtime = service.Runtime()
    runtime.settings = composition_settings
    pending = asyncio.create_task(runtime._execute(record))
    await asyncio.sleep(0.03)
    assert not pending.done() and upstreams["gets"] == []
    pending.cancel()
    await asyncio.gather(pending, return_exceptions=True)
    await runtime.close()
    assert store.get(record["task_id"]) == record
    resumed = service.Runtime()
    resumed.settings = composition_settings
    try:
        async with asyncio.timeout(2):
            await resumed._execute(store.get(record["task_id"]))
    finally:
        await resumed.close()
    final = store.get(record["task_id"])
    assert final["data"]["match_deadline"] == record["data"]["match_deadline"]
    if query_started:
        assert final["data"]["error"]["code"] == "matching_query_unknown" and upstreams["gets"] == []
    else:
        assert final["status"] == "succeeded" and len(upstreams["gets"]) == 1
    assert upstreams["posts"] == []


@pytest.mark.anyio
@pytest.mark.parametrize("callback_status", ["success", "failed"])
async def test_callback_wins_race_with_query(upstreams, composition_settings, composition_case, monkeypatch, callback_status):
    """补查期间回调先落库，迟到查询不能覆盖结果；重启从保存的阶段继续。"""
    store.initialize_schema()
    record = store.create(composition_case["request"], composition_settings.output())
    record = store.advance(record, "matching", template=composition_case["template"], duration_ms=8000,
                           segmentation={"segments": composition_case["segments"]}, match_id="upstream",
                           match_url=f"{composition_settings.match_base_url}/api/v1/tasks/upstream",
                           match_deadline=service.deadline(-1), match_callback_token="per-task-token")
    runtime = service.Runtime()
    runtime.settings = composition_settings

    async def query(matching, task_id, url):
        """模拟补查在途时收到了有效回调，随后查询才返回相反状态。"""
        assert store.get(record["task_id"])["data"]["match_query_started"] is True
        callback = MatchCallback(taskId="upstream", status=callback_status, result={"segments": composition_case["matches"]})
        await runtime.receive_match_callback(record["task_id"], "per-task-token", callback)
        if callback_status == "success":
            raise service.CompositionError("matching_failed", "迟到补查失败", "matching")
        return {"segments": composition_case["matches"]}

    monkeypatch.setattr(service.Matching, "query_once", query)
    try:
        await runtime._execute(record)
    finally:
        await runtime.close()
    saved = store.get(record["task_id"])
    assert saved["stage"] == ("assembling" if callback_status == "success" else "failed")
    resumed = service.Runtime()
    resumed.settings = composition_settings
    try:
        await resumed._execute(saved)
    finally:
        await resumed.close()
    final = store.get(record["task_id"])
    assert final["status"] == ("succeeded" if callback_status == "success" else "failed")
    assert len(upstreams["submits"]) == (1 if callback_status == "success" else 0)


@pytest.mark.anyio
async def test_concurrent_callbacks_advance_one_version(composition_settings, composition_case, composition_runtime):
    """两份并发重复回调只推进一个版本，结果落库后再回调不会重复推进。"""
    store.initialize_schema()
    record = store.create(composition_case["request"], composition_settings.output())
    record = store.advance(record, "matching", segmentation={"segments": composition_case["segments"]},
                           match_id="upstream", match_callback_token="per-task-token")
    callback = MatchCallback(taskId="upstream", status="success", result={"segments": composition_case["matches"]})
    await asyncio.gather(*(composition_runtime.receive_match_callback(record["task_id"], "per-task-token", callback) for _ in range(2)))
    saved = store.get(record["task_id"])
    assert saved["stage"] == "assembling" and saved["version"] == record["version"] + 1
    assert len(saved["data"]["matches"]) == len(composition_case["matches"])


@pytest.mark.parametrize("conflicts,expected", [(2, 200), (3, 503)])
def test_callback_conditional_conflicts_are_bounded(upstreams, client, pending_match, monkeypatch, conflicts, expected):
    """短暂版本竞争重新读取后可保存，持续竞争返回可重试 503，绝不虚报落库。"""
    record, url, body = pending_match
    task_id = record["task_id"]
    original, calls = store.advance, []

    def conflict(*args, **kwargs):
        """在限定次数内模拟版本冲突，之后使用真实事务。"""
        calls.append(1)
        return None if len(calls) <= conflicts else original(*args, **kwargs)

    monkeypatch.setattr(store, "advance", conflict)
    assert client.post(url, json=body).status_code == expected
    monkeypatch.setattr(store, "advance", original)
    if expected == 503:
        assert len(calls) == 3 and store.get(task_id) == record
        assert client.post(url, json=body).status_code == 200
    assert finished(client, task_id)["status"] == "succeeded"
    assert len(upstreams["submits"]) == 1


@pytest.mark.anyio
async def test_legacy_queued_task_without_base_fails_before_cost(upstreams, composition_settings, composition_case, composition_runtime):
    """旧 queued 快照无受理地址时明确失败，避免成本调用后才发现无法生成回调。"""
    store.initialize_schema()
    record = store.create(composition_case["request"], composition_settings.output())
    await composition_runtime._execute(record)
    assert store.get(record["task_id"])["data"]["error"]["code"] == "callback_address_missing"
    assert upstreams["asr_calls"] == 0 and upstreams["posts"] == upstreams["submits"] == []


@pytest.mark.parametrize('public_base', ['', 'https://public.example.test/'])
def test_callback_uses_public_base_frozen_at_acceptance(upstreams, client, composition_case, monkeypatch, public_base):
    """从 localhost 提交时优先使用公网配置；后续地址变更不能改变已受理任务的回调。"""
    monkeypatch.setenv('COMPOSITION_PUBLIC_BASE_URL', public_base)
    upstreams['release'].clear()
    try:
        response = client.post(BASE, json=composition_case['request'])
        assert response.status_code == 200
        task_id = response.json()['data']
        expected = public_base.rstrip('/') or 'http://testserver'
        assert store.get(task_id)['data']['callback_base_url'] == expected
        assert upstreams['entered'].wait(2)
        monkeypatch.setenv('COMPOSITION_PUBLIC_BASE_URL', 'https://later.example.test')
    finally:
        upstreams['release'].set()
    assert finished(client, task_id)['status'] == 'succeeded'
    assert upstreams['posts'][0]['callback_url'].startswith(f'{expected}{BASE}/{task_id}/segment-match-callback?token=')
    assert upstreams['gets'] == [] and len(upstreams['submits']) == 1


def test_invalid_public_base_prevents_acceptance(upstreams, client, composition_case, monkeypatch):
    """公网地址非法时返回 503，不保存任务也不启动 ASR 或匹配。"""
    monkeypatch.setenv('COMPOSITION_PUBLIC_BASE_URL', 'https://user:secret@public.example.test')
    response = client.post(BASE, json=composition_case['request'])
    assert response.status_code == 503 and 'secret' not in response.text
    assert store.pending([], 1) == [] and upstreams['asr_calls'] == 0 and upstreams['posts'] == []


def notified(task_id):
    """只观察隔离数据库中的通知结果，不用 GET 代替回调；最多三十秒，成功后立即返回。"""
    end = monotonic() + 30
    while monotonic() < end:
        record = store.get(task_id)
        if record["data"].get("notification_status") in ("sent", "failed"):
            return record
        sleep(0.005)
    pytest.fail("终态通知未在测试预算内结束")


@pytest.fixture
def notification_task(composition_case, composition_settings):
    """创建真实落库且尚未通知的成功终态，用于恢复、并发和持久化故障测试。"""
    store.initialize_schema()
    record = store.create({**composition_case["request"], "callbackUrl": "https://notify.example.test/result"},
                          composition_settings.output(), "https://composition.example.test")
    return store.advance(record, "completed", status="succeeded", result={"mediaId": "ims-media", "durationSeconds": 8.02})


def test_success_notification_uses_flat_callback_contract(upstreams, client, composition_case):
    """成功终态落库后自动通知，带可用地址；GET 与迟到上游回调均不重复通知或渲染。"""
    url = "https://notify.example.test/result?token=a%2Fb&source=composition"
    accepted = client.post(BASE, json={**composition_case["request"], "callbackUrl": url})
    assert accepted.status_code == 200
    task_id = accepted.json()["data"]
    record = notified(task_id)
    assert record["status"] == "succeeded" and record["data"]["notification_status"] == "sent"
    assert len(upstreams["notifications"]) == 1
    notification = upstreams["notifications"][0]
    assert notification["url"] == url and notification["method"] == "POST"
    assert notification["stored_status"] == "succeeded" and notification["stored_stage"] == "completed"
    assert notification["stored_notification"] == "sending"
    assert "authorization" not in notification["headers"]
    assert notification["headers"]["content-type"] == "application/json"
    body = notification["body"]
    queried = client.get(accepted.headers["Location"]).json()
    assert body == {"taskId": task_id, "status": "succeed",
                    "videoUrl": record["data"]["result"]["videoUrl"], "errorMessage": None}
    assert queried["status"] == "succeeded" and queried["taskId"] == task_id
    assert queried["result"]["durationSeconds"] == 8.02
    assert body["videoUrl"] == queried["result"]["videoUrl"]
    assert body["videoUrl"].endswith(f"imv/video_composition/{task_id}.mp4")
    assert len(upstreams["playbacks"]) == 1
    assert client.post(record["data"]["match_request"]["callback_url"], json={"taskId": "upstream", "status": "failed"}).status_code == 200
    assert client.get(accepted.headers["Location"]).status_code == 200
    assert store.get(task_id) == record
    assert len(upstreams["notifications"]) == len(upstreams["submits"]) == 1


@pytest.mark.parametrize("failure", ["asr", "segmentation", "matching", "storage", "render"])
def test_failure_notification_contains_safe_terminal_result(upstreams, client, composition_case, failure):
    """各阶段失败只通知四个约定字段；错误摘要与 GET 一致，不泄漏原始异常。"""
    upstreams["failure"] = failure
    if failure == "render":
        upstreams["render_states"] = ["Failed"]
    accepted = client.post(BASE, json={**composition_case["request"], "callbackUrl": "https://notify.example.test/result"})
    task_id = accepted.json()["data"]
    record = notified(task_id)
    assert record["status"] == "failed" and record["data"]["notification_status"] == "sent"
    assert len(upstreams["notifications"]) == 1
    body = upstreams["notifications"][0]["body"]
    queried = client.get(accepted.headers["Location"]).json()
    assert body == {"taskId": task_id, "status": "failed", "videoUrl": None,
                    "errorMessage": queried["error"]["message"]}
    assert body["errorMessage"]
    assert "private-key" not in json.dumps(body) and upstreams["playbacks"] == []


@pytest.mark.parametrize("callback", [{}, {"callbackUrl": None}])
def test_omitted_notification_retains_query_only_behavior(upstreams, client, composition_case, callback):
    """省略或 null 不发送终态通知，也不安排历史任务通知；原查询接口照常工作。"""
    task_id = client.post(BASE, json={**composition_case["request"], **callback}).json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    assert "notification_status" not in store.get(task_id)["data"]
    assert upstreams["notifications"] == [] and store.pending([], 10) == []


@pytest.mark.parametrize("url", [
    "", "notify.example.test", "ftp://notify.example.test/result", "[回调](https://notify.example.test/result)",
    "https://user:secret@notify.example.test/result", "https://notify.example.test/result#fragment",
    " https://notify.example.test/result", "https://notify.example.test/invalid path",
])
def test_invalid_notification_url_rejected_before_acceptance(upstreams, client, composition_case, url):
    """Pydantic 在受理前拒绝无效回调地址，既不保存任务也不调用外部服务。"""
    response = client.post(BASE, json={**composition_case["request"], "callbackUrl": url})
    assert response.status_code == 422 and store.pending([], 10) == []
    assert upstreams["asr_calls"] == 0 and upstreams["notifications"] == []


def test_request_openapi_hides_internal_mode_and_uses_camel_case(client):
    """公开契约不含内部模式或手动字幕上限，回调地址与其他请求字段保持 camelCase。"""
    schemas = client.get("/openapi.json").json()["components"]["schemas"]
    schema = schemas["CompositionRequest"]
    assert "callbackUrl" in schema["properties"] and "callback_url" not in schema["properties"]
    assert "callbackUrl" not in schema["required"]
    assert "compositionMode" not in schema["properties"] and "composition_mode" not in schema["properties"]
    assert "copy" in schema["properties"]
    assert set(schemas["ProcessRules"]["properties"]) == {"videoDuration", "shotDurations"}


@pytest.mark.parametrize("code,error,expected", [
    (200, None, "sent"), (204, None, "sent"), (302, None, "failed"),
    (400, None, "failed"), (500, None, "failed"),
    (204, httpx.ConnectError, "failed"), (204, httpx.ReadTimeout, "failed"),
])
def test_notification_delivery_retries_three_times_without_changing_result(upstreams, client, composition_case, code, error, expected):
    """只把 2xx 视为送达；HTTP 或传输失败额外重试三次，保留终态且不泄漏异常。"""
    upstreams.update(notification_code=code, notification_error=error)
    accepted = client.post(BASE, json={**composition_case["request"], "callbackUrl": "https://notify.example.test/result"})
    record = notified(accepted.json()["data"])
    assert record["data"]["notification_status"] == expected and record["status"] == "succeeded"
    body = client.get(accepted.headers["Location"]).json()
    assert body["status"] == "succeeded" and "private-notification" not in json.dumps(body)
    attempts = 1 if expected == "sent" else 4
    assert len(upstreams["notifications"]) == record["data"]["notification_attempts"] == attempts
    assert len(upstreams["submits"]) == 1
    assert all(item["body"] == upstreams["notifications"][0]["body"] for item in upstreams["notifications"])
    assert store.pending([], 10) == [] and store.get(record["task_id"]) == record


def test_notification_timeout_allows_one_query_without_new_render(upstreams, client, composition_case, monkeypatch):
    """接收端无响应时回调请求有界结束；调用方等待后只 GET 一次即可取结果，无须再合成。"""
    monkeypatch.setenv("COMPOSITION_HTTP_TIMEOUT_SECONDS", "1")
    upstreams["notification_release"].clear()
    accepted = client.post(BASE, json={**composition_case["request"], "callbackUrl": "https://notify.example.test/result"})
    try:
        assert upstreams["notification_entered"].wait(3)
        record = notified(accepted.json()["data"])
        assert record["data"]["notification_status"] == "failed"
        response = client.get(accepted.headers["Location"])
        assert response.status_code == 200 and response.json()["status"] == "succeeded"
        assert len(upstreams["notifications"]) == 4 and len(upstreams["submits"]) == 1
        assert store.pending([], 10) == []
        assert all(client.is_closed for client in upstreams["http_clients"])
    finally:
        upstreams["notification_release"].set()


@pytest.mark.parametrize("callback", [True, False])
def test_matching_whitespace_keeps_local_subtitles_and_raw_receipt(upstreams, client, composition_case, composition_logs, callback):
    """回调和补查均容忍首尾空白；字幕用本地短句，日志保留上游原文及额外未命中原因。"""
    upstreams["callback"] = callback
    composition_case["segments"][0]["text"] = " \n甲乙丙丁。\t"
    composition_case["segments"][0]["subtitle_parts"] = [
        {"text": "甲乙", "start_time": 1, "end_time": 2},
        {"text": "丙丁", "start_time": 2, "end_time": 3},
    ]
    composition_case["matches"][1]["text"] = "\t戊己庚辛。 \n"
    composition_case["matches"][0]["matched_candidate_reason"] = "no_candidates"
    response = client.post(BASE, json=composition_case["request"])
    assert response.status_code == 200
    task_id = response.json()["data"]
    result = finished(client, task_id)
    assert result["status"] == "succeeded", result
    data = store.get(task_id)["data"]
    assert data["segmentation"]["segments"] == composition_case["segments"]
    subtitles = data["timeline"]["SubtitleTracks"][1]["SubtitleTrackClips"]
    assert [item["Content"] for item in subtitles] == ["甲乙", "丙丁", "戊己庚辛"]
    assert [(item["TimelineIn"], item["TimelineOut"]) for item in subtitles] == [(1, 2), (2, 3), (4, 6)]
    rows = composition_logs(task_id)
    if callback:
        receipt = next(row["details"]["output"] for row in rows if row["event"] == "match_callback_received")
    else:
        receipt = next(row["details"]["output"]["body"] for row in rows
                       if row["event"] == "http_response" and row["stage"] == "matching"
                       and row["details"]["output"]["http_status"] == 200)
    assert receipt["result"]["segments"] == composition_case["matches"]
    assert len(upstreams["gets"]) == int(not callback)


def test_execution_logs_cover_inputs_outputs_and_notification(upstreams, client, composition_case, composition_logs):
    """真实编排的每个步骤输入输出、原始素材回调原因和最终通知均写文件，保留实际媒体链接但隐藏回调凭证。"""
    composition_case["matches"][0]["matched_candidate_reason"] = "no_candidates"
    request = {**composition_case["request"], "callbackUrl": "https://notify.example.test/result?token=hidden-callback"}
    accepted = client.post(BASE, json=request)
    assert accepted.status_code == 200
    task_id = accepted.json()["data"]
    record = notified(task_id)
    response = client.get(f"{BASE}/{task_id}")
    assert response.status_code == 200 and record["data"]["notification_status"] == "sent"
    saved, = composition_logs(task_id, raw=True)
    from server.video_composition.execution_log import MODULES, expand_columns, sanitize
    assert all(saved[name]["input"] and saved[name]["output"] for name in MODULES)
    assert all(set(entry) == {"time", "action", "status"}
               for name in MODULES for entry in saved[name]["execute_log"])
    rows = composition_logs(task_id)
    started = {row["details"]["step"]: row["details"]["input"] for row in rows if row["event"] == "step_started"}
    outputs = {row["details"]["step"]: row["details"].get("output") for row in rows if row["event"] == "step_finished"}
    assert set(started) == set(outputs) == {"template", "remotion_snapshot", "remotion_render", "asr", "segmentation", "match_submit", "material_probe", "duration_trim", "subtitle_capacity", "assembling", "ims_storage", "ims_submit", "ims_query", "playback", "zos_upload"}
    assert started["template"] == {"style_id": request["styleId"]}
    assert outputs["template"] == composition_case["template"]
    assert outputs["asr"] == upstreams["raw"] == started["segmentation"]["asr_result"]
    assert outputs["segmentation"]["segments"] == composition_case["segments"]
    assert started["assembling"]["segments"] == composition_case["segments"]
    submitted_timeline = sanitize(record["data"]["ims_request"]["timeline"])
    assert any(item["data"] == submitted_timeline for item in expand_columns(saved)["timeline"]["output"])
    assert submitted_timeline["SubtitleTracks"][1]["SubtitleTrackClips"][0]["Content"] == "甲乙丙丁"
    assert started["ims_submit"]["timeline"] == submitted_timeline and outputs["ims_submit"] == {"JobId": "ims-job"}
    assert outputs["ims_query"]["MediaProducingJob"]["Status"] == "Success"
    assert outputs["playback"] == {"aliyun_video_url": upstreams["zos_uploads"][0][0]}
    assert outputs["zos_upload"] == {"zos_object_key": record["data"]["zos_object_key"], "zos_video_url": record["data"]["result"]["videoUrl"]}
    expanded = expand_columns(saved)
    cloud_result = {"mediaId": "ims-media", "durationSeconds": record["data"]["result"]["durationSeconds"]}
    assert any(item["data"] == cloud_result for item in expanded["ims"]["output"])
    assert not any(item["data"] == cloud_result for item in expanded["zos"]["output"])
    assert any(item["data"] == response.json()["result"] for item in expanded["zos"]["output"])
    skipped = {row["stage"]: row["details"]["output"]["reason"] for row in rows if row["event"] == "step_skipped"}
    assert {"translation", "frame_mask_upload", "avatar_opening", "split_screen"} <= skipped.keys()
    assert all(skipped.values())
    callback = next(row for row in rows if row["event"] == "match_callback_received")
    assert "input" not in callback["details"]
    assert callback["details"]["output"]["result"]["segments"][0]["matched_candidate_reason"] == "no_candidates"
    assert not any(item["action"] == "matching.match_callback_received" for item in saved["matching"]["input"])
    http = [row["details"] for row in rows if row["event"] == "http_response"]
    assert any(item["step"] == "matching" and item["output"]["http_status"] == 202 for item in http)
    assert any(item["step"] == "notification" and item["output"]["http_status"] == 204 for item in http)
    queried = [row for row in rows if row["event"] == "response_ready" and row["stage"] == "response"][-1]
    assert queried["details"]["output"]["result"]["videoUrl"] == response.json()["result"]["videoUrl"]
    assert response.json()["result"]["videoUrl"].endswith(f"imv/video_composition/{task_id}.mp4")
    text = json.dumps(rows, default=str)
    assert "hidden-callback" not in text
    assert "Signature=1" in outputs["playback"]["aliyun_video_url"] and "token=a%2Fb" in text
    assert saved["request"]["input"][0]["data"]["text"] == request["text"]
    assert set(saved["request"]["input"][0]["data"]) == set(request)
    assert expand_columns(saved)["request"]["output"][-1]["data"] == response.json()
    assert len([row for row in rows if row["event"] == "task_finished"]) == 1
    assert queried["task_finished_at"] == record["updated_at"].replace(tzinfo=None)


def test_playback_must_be_ready_before_success_and_notification(upstreams, client, composition_case, composition_logs):
    """云端 Success 后取址两次失败仍保持 processing；取得地址后才成功并复用地址通知。"""
    upstreams["playback_errors"] = 2
    upstreams["playback_release"].clear()
    task_id = client.post(BASE, json={**composition_case["request"], "callbackUrl": "https://notify.example.test/result"}).json()["data"]
    try:
        assert upstreams["playback_entered"].wait(3)
        record = store.get(task_id)
        assert record["status"] == "processing" and record["stage"] == "rendering"
        assert "notification_status" not in record["data"] and upstreams["notifications"] == []
        response = client.get(f"{BASE}/{task_id}")
        assert response.status_code == 200 and response.json()["result"] is None
        assert response.json()["stage"] == "uploading"
    finally:
        upstreams["playback_release"].set()
    record = notified(task_id)
    rows = composition_logs(task_id)
    failures = [row for row in rows if row["event"] == "step_failed" and row["details"]["step"] == "playback"]
    assert len(failures) == 2 and all(row["details"]["exceptions"][0]["type"] == "ValueError" for row in failures)
    saved, = composition_logs(task_id, raw=True)
    assert saved["ims"]["error_log"]
    assert record["status"] == "succeeded" and record["data"]["notification_status"] == "sent"
    assert len(upstreams["playbacks"]) == 3 and len(upstreams["renders"]) == 1
    assert upstreams["notifications"][0]["body"]["videoUrl"].endswith(f"imv/video_composition/{task_id}.mp4")
    events = [row["event"] for row in rows]
    assert events.index("task_finished") < events.index("notification_started")
    upstreams["failure"] = "playback"
    assert client.get(f"{BASE}/{task_id}").json()["result"]["videoUrl"] == record["data"]["result"]["videoUrl"]
    upstreams["failure"] = None
    assert client.get(f"{BASE}/{task_id}").status_code == 200
    assert store.get(task_id) == record and len(upstreams["notifications"]) == 1


@pytest.mark.anyio
@pytest.mark.parametrize("expired", [False, True])
async def test_playback_resume_and_timeout(upstreams, composition_case, composition_runtime, expired):
    """恢复已渲染任务只获取地址；取址期限耗尽记录明确失败，不发送成功通知或重提渲染。"""
    store.initialize_schema()
    record = store.create({**composition_case["request"], "callbackUrl": "https://notify.example.test/result"},
                          composition_runtime.settings.output(), "https://composition.test")
    record = store.advance(record, "rendering", ims_deadline=service.deadline(0.1 if expired else 10),
                           result={"mediaId": "ims-media", "durationSeconds": 8.02})
    upstreams["failure"] = "playback" if expired else None
    await composition_runtime._execute(record)
    current = store.get(record["task_id"])
    assert current["status"] == ("failed" if expired else "succeeded")
    if expired:
        assert current["data"]["error"]["code"] == "playback_timeout"
    await composition_runtime._execute(current)
    body = upstreams["notifications"][0]["body"]
    assert body["status"] == ("failed" if expired else "succeed")
    assert (body["videoUrl"] is None) == expired


@pytest.mark.anyio
async def test_zos_failure_never_publishes_success(upstreams, composition_case, composition_runtime):
    """IMS 已渲染时，ZOS 持续上传失败也不能向查询暴露临时签名地址。"""
    store.initialize_schema()
    record = store.create(composition_case["request"], composition_runtime.settings.output(), "https://composition.test")
    record = store.advance(record, "rendering", result={"mediaId": "ims-media", "durationSeconds": 8.02},
                           ims_deadline=service.deadline(2))
    upstreams["failure"] = "zos"
    await composition_runtime._execute(record)
    saved = store.get(record["task_id"])
    assert saved["status"] == "failed" and saved["data"]["error"]["code"] == "zos_upload_timeout"
    assert saved["data"]["result"] == {"mediaId": "ims-media", "durationSeconds": 8.02}
    assert upstreams["zos_uploads"] and upstreams["submits"] == []
    assert upstreams["renders"] == upstreams["submits"] == []


@pytest.mark.anyio
@pytest.mark.parametrize("error", [None, httpx.ReadTimeout], ids=["http-500", "timeout"])
async def test_pending_retry_recovers_and_stops_on_success(upstreams, notification_task, composition_runtime, monkeypatch, composition_logs, error):
    """失败按计划重试，成功立即停止；文件仍保留首次失败的次数、重试时间与原因。"""
    monkeypatch.setattr(service, "NOTIFICATION_RETRY_DELAYS", (1, 1, 1))
    upstreams.update(notification_code=500, notification_error=error)
    await composition_runtime._execute(notification_task)
    current = store.get(notification_task["task_id"])
    assert current["data"]["notification_attempts"] == 1
    assert current["data"]["notification_status"] == "pending"
    assert datetime.fromisoformat(current["data"]["notification_next_at"]) > datetime.now(UTC)
    assert store.pending([], 10) == []
    await composition_runtime._execute(current)
    assert len(upstreams["notifications"]) == 1
    upstreams.update(notification_code=204, notification_error=None)
    async with app.router.lifespan_context(app):
        async with asyncio.timeout(5):
            while store.get(current["task_id"])["data"]["notification_status"] != "sent":
                await asyncio.sleep(0.01)
        saved = store.get(current["task_id"])
        assert store.pending([], 10) == []
    assert len(upstreams["notifications"]) == saved["data"]["notification_attempts"] == 2
    assert saved["updated_at"] == notification_task["updated_at"]
    logs, = composition_logs(current["task_id"], raw=True)
    failure, = logs["request"]["error_log"]
    assert failure["action"] == "notification.notification_pending"
    from server.video_composition.execution_log import query_log
    detail_file, = query_log(current["task_id"], "error")["files"]
    assert failure["error"]["detail_log_path"] == f"errors/{detail_file['name']}"
    detail = json.loads(detail_file["content"])["error"]
    assert detail["attempt"] == 1
    assert detail["next_at"] == current["data"]["notification_next_at"]
    if error:
        assert detail["exceptions"][0]["type"] == "ReadTimeout"
        assert failure["error"]["message"] == "private-notification-error"
    else:
        assert detail["http_status"] == 500
    assert any(entry["action"] == "notification.notification_sent" for entry in logs["request"]["execute_log"])
    assert all(set(entry) == {"time", "action", "status"} for entry in logs["request"]["execute_log"])


@pytest.mark.anyio
@pytest.mark.parametrize("expired", [False, True])
async def test_notification_reuses_ready_url_until_expiry(upstreams, composition_case, composition_runtime, expired):
    """通知复用可用地址；恢复时地址过期才重新取址，不返回过期链接或再次渲染。"""
    store.initialize_schema()
    record = store.create({**composition_case["request"], "callbackUrl": "https://notify.example.test/result"},
                          composition_runtime.settings.output(), "https://composition.test")
    cached = "https://media.example.test/ready.mp4?Signature=cached"
    record = store.advance(record, "completed", status="succeeded",
                           result={"mediaId": "ims-media", "durationSeconds": 8.02, "videoUrl": cached},
                           video_url_expires_at=service.deadline(-1 if expired else 3600))
    upstreams["failure"] = None if expired else "playback"
    await composition_runtime._execute(record)
    saved = store.get(record["task_id"])
    assert saved["data"]["notification_status"] == "sent"
    assert len(upstreams["playbacks"]) == int(expired)
    url = upstreams["notifications"][0]["body"]["videoUrl"]
    assert (url == cached) == (not expired)
    assert upstreams["renders"] == upstreams["submits"] == []


def test_query_log_failure_preserves_success_response(upstreams, client, composition_case, monkeypatch):
    """任务成功后即使日志表不可写，GET 原结果仍可返回，不重渲染也不改终态。"""
    task_id = client.post(BASE, json=composition_case["request"]).json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    record = store.get(task_id)

    def fail(*args, **kwargs):
        """模拟单独日志写入不可用。"""
        raise OperationalError("log unavailable", {}, Exception("database unavailable"))

    monkeypatch.setattr(store, "add_log", fail)
    response = client.get(f"{BASE}/{task_id}")
    assert response.status_code == 200 and response.json()["status"] == "succeeded"
    assert store.get(task_id) == record and len(upstreams["submits"]) == 1


@pytest.mark.anyio
async def test_pending_notification_recovers_after_restart(upstreams, notification_task):
    """终态和待通知标记同事务保存；重启调度恢复通知，不重跑 ASR、匹配或 IMS。"""
    async with app.router.lifespan_context(app):
        async with asyncio.timeout(3):
            while store.get(notification_task["task_id"])["data"]["notification_status"] != "sent":
                await asyncio.sleep(0.005)
        current = store.get(notification_task["task_id"])
    assert len(upstreams["notifications"]) == 1
    assert upstreams["asr_calls"] == 0 and upstreams["posts"] == upstreams["submits"] == upstreams["renders"] == []
    assert current["status"] == notification_task["status"] and current["updated_at"] == notification_task["updated_at"]


@pytest.mark.anyio
async def test_concurrent_notification_claims_send_once(upstreams, notification_task, composition_runtime):
    """重复调度同一终态仅一个版本能认领通知，已发任务与陈旧快照都不能重发。"""
    await asyncio.gather(composition_runtime._execute(notification_task), composition_runtime._execute(notification_task))
    current = store.get(notification_task["task_id"])
    await composition_runtime._execute(current)
    await composition_runtime._execute(notification_task)
    assert len(upstreams["notifications"]) == 1 and current["data"]["notification_status"] == "sent"
    assert store.pending([], 10) == [] and store.get(current["task_id"]) == current


@pytest.mark.anyio
@pytest.mark.parametrize("fail_status,expected,calls", [("sending", "pending", 0), ("sent", "sending", 1)])
async def test_notification_storage_failures_never_duplicate_post(upstreams, notification_task, monkeypatch, fail_status, expected, calls, composition_runtime):
    """认领失败禁止网络副作用；送达后保存失败保留已认领状态，恢复不重复 POST。"""
    original = store.notification_status

    def fail(record, status, details=None):
        """在指定事务步骤失败，其他通知状态更新使用真实数据库。"""
        if status == fail_status:
            raise OperationalError("private SQL", {}, Exception("private database"))
        return original(record, status, details)

    monkeypatch.setattr(store, "notification_status", fail)
    await composition_runtime._execute(notification_task)
    current = store.get(notification_task["task_id"])
    assert current["status"] == "succeeded" and current["data"]["notification_status"] == expected
    assert len(upstreams["notifications"]) == calls
    monkeypatch.setattr(store, "notification_status", original)
    await composition_runtime._execute(current)
    assert len(upstreams["notifications"]) == 1
    assert store.get(notification_task["task_id"])["updated_at"] == notification_task["updated_at"]


@pytest.mark.anyio
async def test_cancelled_notification_is_not_replayed_on_restart(upstreams, notification_task, composition_settings):
    """退出取消在途通知并回收协程；受理不明的 sending 状态在重启后不会重复投递。"""
    upstreams["notification_release"].clear()
    runtime = service.Runtime()
    runtime.settings = composition_settings
    task = asyncio.create_task(runtime._execute(notification_task))
    runtime.active[notification_task["task_id"]] = task
    async with asyncio.timeout(2):
        while not upstreams["notification_entered"].is_set():
            await asyncio.sleep(0.005)
    await runtime.close()
    assert task.cancelled() and not runtime.active and not runtime.threads
    assert all(client.is_closed for client in upstreams["http_clients"])
    current = store.get(notification_task["task_id"])
    assert current["data"]["notification_status"] == "sending" and current["status"] == "succeeded"
    assert store.pending([], 10) == []
    upstreams["notification_release"].set()
    async with app.router.lifespan_context(app):
        await app.state.video_composition._execute(current)
    assert len(upstreams["notifications"]) == 1 and upstreams["submits"] == []


@pytest.mark.anyio
async def test_matching_failure_without_active_job_still_notifies(upstreams, composition_settings, composition_case):
    """上游失败回调到达时没有运行中的 Job，终态仍会被已有调度器拾取并通知调用方。"""
    store.initialize_schema()
    record = store.create({**composition_case["request"], "callbackUrl": "https://notify.example.test/result"},
                          composition_settings.output(), "https://composition.example.test")
    record = store.advance(record, "matching", match_id="upstream", match_callback_token="test-token")
    receiver = service.Runtime()
    try:
        await receiver.receive_match_callback(record["task_id"], "test-token", MatchCallback(taskId="upstream", status="failed"))
    finally:
        await receiver.close()
    async with app.router.lifespan_context(app):
        runtime = app.state.video_composition
        async with asyncio.timeout(3):
            while store.get(record["task_id"])["data"].get("notification_status") != "sent":
                await asyncio.sleep(0.005)
        current = store.get(record["task_id"])
        await runtime.receive_match_callback(record["task_id"], "test-token", MatchCallback(taskId="upstream", status="failed"))
        assert store.get(record["task_id"]) == current
    assert len(upstreams["notifications"]) == 1
    assert upstreams["notifications"][0]["body"]["errorMessage"] == "素材匹配任务失败"
    assert upstreams["submits"] == []


@pytest.mark.parametrize("callback", [False, True])
def test_client_ims_credentials_drive_submit_and_playback(upstreams, client, composition_case, monkeypatch, callback):
    """两客户端提交、查询和回调独立；覆盖有/无服务器凭据，秘密不落库。"""
    from urllib.parse import quote
    seen = []
    original = ims.IMS

    def provider(settings, **kwargs):
        """保留完整模拟 SDK 流程，记录实际构造 SDK 的配置边界。"""
        assert settings.composition_concurrency != 99
        seen.append((settings.ims_access_key_id.get_secret_value(), settings.ims_access_key_secret.get_secret_value()))
        return original(settings, **kwargs)

    monkeypatch.setattr(ims, "IMS", provider)
    if not callback:
        monkeypatch.delenv("ALIBABA_CLOUD_ACCESS_KEY_ID")
        monkeypatch.delenv("ALIBABA_CLOUD_ACCESS_KEY_SECRET")
    upstreams["release"].clear()
    requests = []
    for name in ("client-a", "client-b"):
        header = {"X-IMS-Config": quote(json.dumps({"ims_access_key_id": name, "ims_access_key_secret": name + "-private", "composition_concurrency": 99}))}
        payload = composition_case["request"] | ({"callbackUrl": "https://notify.example.test/result"} if callback else {})
        response = client.post(BASE, json=payload, headers=header)
        assert response.status_code == 200
        requests.append((response.json()["data"], header))
    upstreams["release"].set()
    for task_id, header in requests:
        assert finished(client, task_id, header)["status"] == "succeeded"
        if callback:
            assert notified(task_id)["data"]["notification_status"] == "sent"
        record = store.get(task_id)
        assert "private" not in json.dumps(record, default=str)
        assert client.get(f"{BASE}/{task_id}").json()["result"]["videoUrl"] == record["data"]["result"]["videoUrl"]
    assert set(seen) == {("client-a", "client-a-private"), ("client-b", "client-b-private")}
    assert len(seen) == 4
    assert len(upstreams["notifications"]) == (2 if callback else 0)
    # 新成功任务读取已持久化的公开地址，查询头不会再触发 IMS。
    assert client.get(f"{BASE}/{requests[0][0]}", headers=requests[1][1]).status_code == 200
    assert len(seen) == 4
    from server.video_composition.execution_log import LOG_QUEUE, read_log
    LOG_QUEUE.join()
    logs = [read_log(task_id) for task_id, _ in requests]
    assert "private" not in json.dumps(logs)
    if not callback:
        assert client.post(BASE, json=composition_case["request"]).status_code == 503


@pytest.mark.parametrize("config", [
    {"ims_access_key_secret": "private"},
    {"ims_access_key_id": "id", "ims_access_key_secret": "private", "ims_endpoint": "evil.test"},
])
def test_client_ims_validation_is_private(upstreams, client, composition_case, config):
    """复用原有凭据必填与官方主机校验，输入不进入日志或响应。"""
    from urllib.parse import quote
    response = client.post(BASE, json=composition_case["request"], headers={"X-IMS-Config": quote(json.dumps(config))})
    assert response.status_code == 422
    assert response.json() == {"detail": "客户端服务配置无效，请检查设置"}
    assert "private" not in response.text
    assert upstreams["asr_calls"] == 0
    assert store.pending([], 10) == []


def test_client_ims_restart_does_not_fall_back_to_server(composition_settings, composition_case):
    """缺任务快照明确标记为不可恢复并提示重新提交，不切换到服务端另一个账号。"""
    store.initialize_schema()
    record = store.create(composition_case["request"], composition_settings.output() | {"client_config": True}, "https://callback.test")
    runtime = service.Runtime()
    asyncio.run(runtime._execute(record))
    result = store.get(record["task_id"])
    assert result["status"] == "failed"
    assert result["data"]["error"]["code"] == "client_config_missing"
    assert "重新提交" in result["data"]["error"]["message"]
    assert not runtime.client_configs and not runtime.active


def test_client_ims_restart_fails_notification_without_retry(upstreams, composition_settings, composition_case):
    """旧成功记录重启后尚未取址且凭据快照已丢失，通知按最终失败处理。"""
    store.initialize_schema()
    request = composition_case["request"] | {"callbackUrl": "https://notify.example.test/result"}
    record = store.create(request, composition_settings.output() | {"client_config": True}, "https://callback.test")
    # 云端已完成但只保存了媒资信息，播放地址必须重新取址，因此该通知离不开客户端凭据。
    record = store.advance(record, "completed", status="succeeded", result={"mediaId": "media-1", "durationSeconds": 8})
    assert record["data"]["notification_status"] == "pending"
    runtime = service.Runtime()
    asyncio.run(runtime._execute(record))
    result = store.get(record["task_id"])
    assert result["data"]["notification_status"] == "failed"
    assert result["data"]["notification_attempts"] == 1
    assert upstreams["notifications"] == []
    assert not runtime.client_configs and not runtime.active


def test_zos_address_available_while_log_writer_is_blocked(upstreams, client, composition_case, monkeypatch):
    """日志磁盘阻塞时，POST、完整合成和 GET 成功地址均可完成。"""
    from server.video_composition import execution_log

    entered, release = Event(), Event()
    original = execution_log.write_log

    def blocked_write(*args, **kwargs):
        """阻塞后台文件线程，直到业务响应检查完成才允许写盘。"""
        entered.set()
        assert release.wait(15)
        return original(*args, **kwargs)

    monkeypatch.setattr(execution_log, "write_log", blocked_write)
    try:
        response = client.post(BASE, json=composition_case["request"])
        assert response.status_code == 200 and entered.wait(2)
        task_id = response.json()["data"]
        end = monotonic() + 10
        while store.get(task_id)["status"] not in ("succeeded", "failed") and monotonic() < end:
            sleep(0.01)
        result = client.get(f"{BASE}/{task_id}")
        assert result.status_code == 200 and result.json()["status"] == "succeeded"
        assert result.json()["result"]["videoUrl"].endswith(f"imv/video_composition/{task_id}.mp4")
        assert not (execution_log.LOG_ROOT / "video_composition" / task_id).exists()
    finally:
        release.set()
        execution_log.LOG_QUEUE.join()
    assert (execution_log.LOG_ROOT / "video_composition" / task_id / "zos.json").exists()


@pytest.mark.anyio
async def test_preview_settings_excluded_from_composition_snapshot(upstreams, client, composition_case, composition_runtime):
    """真实模板可读取预览取景，但普通合成在准备入口剔除它，不传给后续渲染。"""
    template = composition_case["template"]
    response = post_template(client, {**{key: template[key] for key in ("template_id", "name", "tracks", "effect_ids")},
                                      "avatar_preview": {"x": 15, "y": 70, "source": 2}})
    assert response.status_code == 200, response.text
    record = await composition_runtime.accept(CompositionRequest.model_validate(composition_case["request"]), "http://testserver")
    await service.Job(composition_runtime, record, composition_runtime.settings).prepare()
    assert "avatar_preview" not in store.get(record["task_id"])["data"]["template"]


@pytest.mark.anyio
async def test_english_script_and_title_skip_translation_and_preserve_internal_commas(
    upstreams, composition_case, composition_runtime, composition_logs, monkeypatch,
):
    """英文口播与英文标题跳过 translate 模型调用，直接填充英文文字与关键词，且字幕保留句内逗号与词内撇号。"""
    from server.video_composition.schema import Segment
    from server.video_composition.text_events import subtitle_events

    monkeypatch.setattr(service, "translate", lambda *args, **kwargs: pytest.fail("英文内容不应调用 translate"))
    template = deepcopy(composition_case["template"])
    title_track = next(track for track in template["tracks"] if track["target"] == "title")
    subtitle_track = next(track for track in template["tracks"] if track["target"] == "subtitle")
    template["tracks"].extend([
        {**deepcopy(title_track), "id": "title-en", "language": "en", "enabled": True},
        {**deepcopy(subtitle_track), "id": "subtitle-en", "language": "en", "enabled": True},
    ])
    request = CompositionRequest.model_validate({
        **composition_case["request"],
        "title": "Networking at the Working Museum",
        "text": "By the way, look at the pretty sunset. It's a beautiful evening.",
    })
    segmented = {
        "title_keyword": "Working Museum",
        "segments": [
            {
                "segment_id": 1,
                "text": "By the way, look at the pretty sunset",
                "keyword": "pretty sunset",
                "start_time": 0.0,
                "end_time": 2.0,
                "level": 2,
                "group_id": [1, 2],
            },
            {
                "segment_id": 2,
                "text": "It's a beautiful evening",
                "keyword": "",
                "start_time": 2.0,
                "end_time": 4.0,
                "level": 1,
                "group_id": [2, 2],
            },
        ],
    }
    store.initialize_schema()
    record = store.create(request.model_dump(mode="json", by_alias=True), composition_runtime.settings.output())
    record = store.advance(record, "segmentation", template=template)
    translated = await service.Job(composition_runtime, record, composition_runtime.settings).translate_texts(segmented, request)
    assert translated["title_en"] == "Networking at the Working Museum"
    assert translated["title_keyword_en"] == "Working Museum"
    assert [item["text_en"] for item in translated["segments"]] == [
        "By the way, look at the pretty sunset",
        "It's a beautiful evening",
    ]
    assert [item["keyword_en"] for item in translated["segments"]] == ["pretty sunset", ""]
    validated = [Segment.model_validate(item) for item in translated["segments"]]
    assert subtitle_events(validated, "zh") == [
        ("By the way, look at the pretty sunset", "pretty sunset", 0.0, 2.0),
        ("It's a beautiful evening", "", 2.0, 4.0),
    ]
    assert subtitle_events(validated, "en") == [
        ("By the way, look at the pretty sunset", "pretty sunset", 0.0, 2.0),
        ("It's a beautiful evening", "", 2.0, 4.0),
    ]
    logs = composition_logs(record["task_id"])
    skipped = next(row for row in logs if row["event"] == "step_skipped" and row["details"]["step"] == "translation")
    assert skipped["details"]["output"] == {"reason": "英文内容无需翻译"}


def test_mixed_chinese_english_subtitle_keyword_shares_text_cleaning_rule():
    """中英混排正文的英文关键词与所属正文共用同一清洗规则，普通字幕与双语字幕均不因撇号失配。"""
    from server.template.schema import EffectTemplateEditor
    from server.video_composition.schema import Segment
    from server.video_composition.text_events import bilingual_events, subtitle_events
    from server.video_composition.timeline import format_subtitle_keyword

    mixed = Segment.model_validate({
        "segment_id": 1,
        "text": "今天介绍 McDonald's 新品。",
        "keyword": "McDonald's",
        "text_en": "Today we introduce McDonald's new product.",
        "keyword_en": "McDonald's",
        "start_time": 0.0,
        "end_time": 2.0,
        "level": 2,
        "group_id": [1, 1],
    })
    assert subtitle_events([mixed], "zh") == [("今天介绍 McDonalds 新品", "McDonalds", 0.0, 2.0)]
    assert subtitle_events([mixed], "en") == [("Today we introduce McDonald's new product", "McDonald's", 0.0, 2.0)]
    assert bilingual_events([mixed]) == [(
        "今天介绍 McDonalds 新品",
        "McDonalds",
        "Today we introduce McDonald's new product",
        "McDonald's",
        0.0,
        2.0,
    )]
    editor = EffectTemplateEditor(subtitle_keyword_bold=True)
    assert format_subtitle_keyword("今天介绍 McDonalds 新品", "McDonalds", editor) == r"今天介绍 {\b1}McDonalds{\b0} 新品"
