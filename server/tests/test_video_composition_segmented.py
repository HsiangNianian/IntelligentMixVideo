"""分段混剪的 HTTP 契约、分组裁剪、音画同步和恢复。运行 uv run --locked pytest tests/test_video_composition_segmented.py。"""

import json
from functools import partial
import shutil
import subprocess
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy import select

from server.segmentation import segment, segmentation
from server.template.schema import TemplateSave
from server.template.store import get_template, save_template
from server.video_composition import media, segmented, service, store
from server.video_composition.errors import CompositionError
from .conftest import template_track
from .test_video_composition import finished, upstreams

BASE = "/api/v1/video-compositions"
URL = "https://media.example.test/"


@pytest.fixture
def body(composition_case):
    """两组商品口播，第一组裁尾，第二组使用备用素材，顶层配音和第一组重复。"""
    return {
        "styleId": composition_case["request"]["styleId"], "title": "商品介绍",
        "openVideo": URL + "start.mp4", "openAudio": URL + "start.wav",
        "endVideo": URL + "end.mp4", "endAudio": URL + "end.wav",
        "copy": "大家好红色款蓝色款再见", "audioUrl": URL + "red.wav", "keyWords": ["红色", "蓝色"],
        "subdivisions": [
            {"subdivisionCopy": "红色款", "subdivisionAudioUrl": URL + "red.wav", "duration": 3,
             "materials": [{"materialUrl": URL + "red.mp4?token=a%2Fb", "duration": 0},
                           {"materialUrl": URL + "unused.mp4", "duration": 32}]},
            {"subdivisionCopy": "蓝色款", "subdivisionAudioUrl": URL + "blue.wav", "duration": 2,
             "materials": [{"materialUrl": URL + "blue.mp4"}, {"materialUrl": URL + "extra.mp4"}]},
        ],
        "backgroundMusic": URL + "music.mp3", "callbackUrl": "https://notify.example.test/result",
    }


@pytest.fixture
def sources(upstreams, monkeypatch):
    """只替换媒体和模型，保留真实切片与字幕时间、数据库事务、IMS 请求构建和通知调度。"""
    monkeypatch.delenv("SEGMENT_MATCH_BASE_URL")
    durations = {"start.wav": "1.123", "red.wav": "2.341", "blue.wav": "2.012", "end.wav": "1.500",
                 "image.wav": "1.001", "pair.wav": "2.133"}
    video_lengths = {"start.mp4": 2, "red.mp4?token=a%2Fb": 5, "blue.mp4": 0.784, "extra.mp4": 8, "end.mp4": 2}

    async def probe(url, timeout, *options):
        """模拟有效音频流，容器时长有意与配音不同。"""
        upstreams["audio_probes"].append(url)
        assert options[:2] == ("-select_streams", "a:0")
        return {"streams": [{"duration": durations[url.removeprefix(URL)]}], "format": {"duration": "100"}}

    async def video(url, timeout, *, use_ticks=False):
        """多余的备用素材未登记，若越组探测会失败。"""
        return video_lengths[url.removeprefix(URL)]

    monkeypatch.setattr(media, "ffprobe_json", probe)
    monkeypatch.setattr(media, "video_duration", video)
    monkeypatch.setattr(service, "segment", segment)
    monkeypatch.setattr(segmentation.punctuation, "restore", lambda text, *, deadline: text)
    model = MagicMock()
    model.return_value.__enter__.return_value.chat.completions.create.return_value = SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content='{"keywords":{},"title_keyword":"商品"}'))])
    monkeypatch.setattr(segmentation, "OpenAI", model)
    return video_lengths


@pytest.mark.parametrize("animated", [False, True])
def test_segmented_composition(upstreams, sources, client, body, animated, monkeypatch, composition_case):
    """同一动效模板生成两种包装，首尾及各组跟随配音毫秒边界，终态仍可查询并回调。"""
    template = composition_case["template"]
    transition = "transition/normal/simplezoom"
    template["tracks"].append(template_track("transition", transition=transition))
    template["effect_ids"].append(transition)
    saved = save_template(TemplateSave.model_validate({k: template[k] for k in ("template_id", "name", "tracks", "effect_ids")}))
    if animated:
        body["materialEditType"] = 4
        body["openingCopy"], body["endingCopy"] = "大家好", "再见"
        del body["copy"]
    else:
        old_id = "a" * 24
        monkeypatch.setenv("IMV_SEGMENTED_STYLE_MAP", json.dumps({old_id: body["styleId"]}))
        body["styleId"] = old_id
    response = client.post(BASE + "/segmented", json=body)
    assert response.status_code == 200, response.text
    task_id = response.json()["data"]
    assert response.json() == {"code": 200, "message": "操作成功", "data": task_id}
    assert response.headers["Location"] == f"{BASE}/{task_id}"
    result = finished(client, task_id)
    assert result["status"] == "succeeded", result
    assert upstreams["notification_entered"].wait(5)
    assert upstreams["notifications"][0]["body"] == {
        "taskId": task_id, "status": "succeed", "videoUrl": result["result"]["videoUrl"], "errorMessage": None,
    }
    assert upstreams["asr_calls"] == 0 and not upstreams["posts"] and not upstreams["gets"]
    assert len(upstreams["submits"]) == 1
    timeline = json.loads(upstreams["submits"][0]["timeline"])
    videos = timeline["VideoTracks"][0]["VideoTrackClips"]
    assert [c["MediaURL"].removeprefix(URL) for c in videos] == [
        "start.mp4", "red.mp4?token=a%2Fb", "blue.mp4", "extra.mp4", "end.mp4",
    ]
    assert [(c["TimelineIn"], c["TimelineOut"]) for c in videos] == [
        (0, 1.123), (1.123, 3.464), (3.464, 4.248), (4.248, 5.476), (5.476, 6.976),
    ]
    assert all(c["In"] == 0 and {"Type": "Volume", "Gain": 0} in c["Effects"] for c in videos)
    assert any(e["Type"] == "DLTransition" for c in videos for e in c["Effects"]) == animated
    assert get_template(saved.template_id).tracks == saved.tracks
    assert videos[3]["Out"] == pytest.approx(1.228)
    narration, music = timeline["AudioTracks"]
    voices = narration["AudioTrackClips"]
    assert upstreams["audio_probes"] == [c["MediaURL"] for c in voices] == [
        URL + name + ".wav" for name in ("start", "red", "blue", "end")]
    assert music["AudioTrackClips"][0]["MediaURL"] == body["backgroundMusic"]
    assert music["AudioTrackClips"][0]["TimelineOut"] == 6.976
    title, subtitles = [t["SubtitleTrackClips"] for t in timeline["SubtitleTracks"][:2]]
    assert ("AaiMotionInEffect" in title[0]) == animated
    assert [c["Content"] for c in subtitles] == ["大家好", "红色款", "蓝色款", "再见"]
    data = store.get(task_id)["data"]
    segments = data["segmentation"]["segments"]
    assert [(s["start_time"], s["end_time"]) for s in segments] == [(c["TimelineIn"], c["TimelineOut"]) for c in voices] == [
        (0, 1.123), (1.123, 3.464), (3.464, 5.476), (5.476, 6.976)]
    # 切片保留毫秒，IMS 字幕对象按 30 fps 对齐整帧，末帧不能越出成片。
    assert [(c["TimelineIn"], c["TimelineOut"]) for c in subtitles] == [
        (0, 34 / 30), (34 / 30, 104 / 30), (104 / 30, 164 / 30), (164 / 30, 209 / 30)]
    assert data["request"]["compositionMode"] == "segmented"
    assert [(s["keyword"], s["level"]) for s in segments] == [("", 1), ("红色", 2), ("蓝色", 2), ("", 1)]


@pytest.mark.parametrize("image", [True, False])
def test_segmented_precise_coverage(sources, client, body, image):
    """整毫秒图片和两段 30 fps 各 32 帧的视频均能铺满本组，不逐素材丢弃不足一毫秒的尾数。"""
    group = body["subdivisions"][0]
    if image:
        group.update(subdivisionAudioUrl=URL + "image.wav",
                     materials=[{"type": "image", "materialUrl": URL + "still.jpg", "duration": 1.001}])
    else:
        sources["32frames.mp4"] = 1.066667
        group.update(subdivisionAudioUrl=URL + "pair.wav", materials=[{"materialUrl": URL + "32frames.mp4"}] * 2)
    response = client.post(BASE + "/segmented", json=body)
    assert response.status_code == 200
    task_id = response.json()["data"]
    result = finished(client, task_id)
    assert result["status"] == "succeeded", result
    timeline = store.get(task_id)["data"]["timeline"]
    clips = timeline["VideoTracks"][0]["VideoTrackClips"]
    voices = timeline["AudioTracks"][0]["AudioTrackClips"]
    assert clips[2 if image else 3]["TimelineIn"] == voices[2]["TimelineIn"] == (2.124 if image else 3.256)
    if not image:
        assert clips[1]["TimelineOut"] == clips[2]["TimelineIn"] == 2.189667
        assert clips[2]["Out"] == pytest.approx(1.066333)


@pytest.mark.anyio
@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="需要 FFmpeg 和 FFprobe")
async def test_exact_frame_durations_do_not_consume_backup(tmp_path, monkeypatch):
    """三个 31 帧镜头恰好覆盖 3.1 秒。逐镜取六位秒数会少一微秒，导致错误读取备用素材。"""
    path = tmp_path / "31frames.mp4"
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=s=64x64:r=30",
        "-frames:v", "31", "-c:v", "mpeg4", str(path),
    ], check=True, timeout=10)
    monkeypatch.setattr(media, "ffprobe_json", partial(media.ffprobe_json, remote=False))
    monkeypatch.setattr(segmented, "audio_duration_ms", AsyncMock(side_effect=[1000, 3100, 1000]))
    video = {"type": "video", "material_url": str(path)}
    groups = [{"audio": "voice", "materials": [video] * count} for count in (1, 3, 1)]
    groups[1]["materials"].append({"type": "video", "material_url": str(tmp_path / "unused.mp4")})
    plan = await segmented.plan_groups(groups, 5, 30)
    assert plan["material_durations"] == [1, 1.033333, 1.033334, 1.033333, 1]


@pytest.mark.anyio
@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="需要 FFmpeg 和 FFprobe")
async def test_real_narration_uses_first_audio_track(tmp_path, monkeypatch):
    """真实双音轨 MKA 的容器跟随较长的第二轨，配音仍只取首轨 DURATION。"""
    path = tmp_path / "two.mka"
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=1.001",
        "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=2.133", "-map", "0:a", "-map", "1:a",
        "-c:a", "pcm_s16le", str(path),
    ], check=True, timeout=10)
    monkeypatch.setattr(media, "ffprobe_json", partial(media.ffprobe_json, remote=False))
    assert await segmented.audio_duration_ms(str(path), 5) == 1001


@pytest.mark.anyio
@pytest.mark.parametrize("stream,count,expected", [
    ({"start_time": "1.5", "tags": {"DURATION-eng": "00:00:02.501900000"}}, 2, 1001),
    ({"duration": "N/A"}, 1, 2133),
    ({"duration": "N/A"}, 2, None),
])
async def test_narration_duration_fallback(monkeypatch, stream, count, expected):
    """标签扣除轨道偏移，只有确认文件仅含这条音轨时才能用容器时长。"""
    probe = {"streams": [stream], "format": {"nb_streams": count, "duration": "2.133"}}
    monkeypatch.setattr(media, "ffprobe_json", AsyncMock(return_value=probe))
    if expected is None:
        with pytest.raises(CompositionError) as error:
            await segmented.audio_duration_ms(URL + "voice.mka", 5)
        assert error.value.error["code"] == "audio_probe_failed"
    else:
        assert await segmented.audio_duration_ms(URL + "voice.mka", 5) == expected


def test_segmented_frame_rounding_without_callback(upstreams, sources, client, body):
    """无回调时也能查询成片，头部少一毫秒时音画共同调整，组内缺口仍使用本组备用。"""
    del body["callbackUrl"]
    sources["start.mp4"] = 1.122
    sources["blue.mp4"] = 1.913
    response = client.post(BASE + "/segmented", json=body)
    assert response.status_code == 200
    task_id = response.json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    saved = store.get(task_id)["data"]
    assert not saved["request"].get("callbackUrl") and not upstreams["notifications"]
    timeline = saved["timeline"]
    clips = timeline["VideoTracks"][0]["VideoTrackClips"]
    voices = timeline["AudioTracks"][0]["AudioTrackClips"]
    assert clips[0]["TimelineOut"] == voices[0]["TimelineOut"] == voices[1]["TimelineIn"] == 1.122
    assert clips[3]["MediaURL"] == URL + "extra.mp4" and clips[3]["Out"] == pytest.approx(0.099)
    assert clips[3]["TimelineOut"] == voices[2]["TimelineOut"] == clips[4]["TimelineIn"]


@pytest.mark.parametrize("failure", ["coverage", "audio", "ending"])
def test_segmented_bad_media_stops_before_render(upstreams, sources, client, body, failure, monkeypatch):
    """组内不足不能借下一组，片尾恰好短一帧不能截掉口播，缺音轨不能用标注秒数替代。"""
    if failure == "coverage":
        sources["red.mp4?token=a%2Fb"] = 1
        body["subdivisions"][0]["materials"].pop()
    elif failure == "ending":
        sources["end.mp4"] = 44 / 30  # 1.5 秒配音对应 45 帧。
    else:
        monkeypatch.setattr(media, "ffprobe_json", AsyncMock(return_value={"streams": [], "format": {"duration": 5}}))
    response = client.post(BASE + "/segmented", json=body)
    assert response.status_code == 200
    result = finished(client, response.json()["data"])
    assert result["status"] == "failed"
    if failure == "coverage":
        assert result["error"]["code"] == "materials_duration_insufficient"
        assert "第 1 组" in result["error"]["message"]
        assert upstreams["audio_probes"] == [body["openAudio"], body["audioUrl"]]
    elif failure == "ending":
        assert result["error"]["code"] == "materials_duration_insufficient"
        assert "片尾" in result["error"]["message"]
    else:
        assert result["error"]["code"] == "audio_probe_failed"
    assert not upstreams["submits"] and upstreams["notification_entered"].wait(5)
    assert upstreams["notifications"][0]["body"]["status"] == "failed"


@pytest.mark.parametrize("bad", [
    {"subdivisions": []}, {"openAudio": "file:///private/test.wav"}, {"materialEditType": 1},
    {"endVideo": ""}, {"copy": "不匹配"}, {"styleId": "a" * 24},
    {"copy": "看一看一看", "subdivisions": [{"subdivisionCopy": "看一看", "subdivisionAudioUrl": URL + "one.wav",
                                       "materials": [{"materialUrl": URL + "one.mp4"}]}]},
    {"subdivisions": [{"subdivisionCopy": "商品", "subdivisionAudioUrl": URL + "one.wav", "materials": []}]},
])
def test_invalid_group_request_does_not_queue(client, body, bad, template_db):
    """缺媒体、错类型、无法拆分的旧文案、未知映射在入队前拒绝，不能污染任务表。"""
    response = client.post(BASE + "/segmented", json={**body, **bad})
    assert response.status_code == 422 and URL not in response.text
    with template_db.connect() as connection:
        assert not connection.execute(select(store.tasks.c.task_id)).all()


@pytest.mark.anyio
async def test_resume_segmented_plan(upstreams, sources, composition_runtime, body, monkeypatch):
    """恢复不再探测媒体，空头尾仍有音画，两个无标点英文分组各自按配音时长显示。"""
    store.initialize_schema()
    del body["copy"]
    body["subdivisions"][0]["subdivisionCopy"] = "choose red"
    body["subdivisions"][1]["subdivisionCopy"] = "or blue"
    request, prepared = segmented.SegmentedRequest.model_validate(body).snapshot()
    record = await composition_runtime.accept(request, "http://testserver", body, prepared=prepared)
    job = service.Job(composition_runtime, store.get(record["task_id"]), composition_runtime.settings)
    await job.prepare()
    assert job.record["stage"] == "assembling"
    monkeypatch.setattr(media, "ffprobe_json", AsyncMock(side_effect=AssertionError("重复探测")))
    monkeypatch.setattr(media, "video_duration", AsyncMock(side_effect=AssertionError("重复探测")))
    await composition_runtime._execute(store.get(record["task_id"]))
    saved = store.get(record["task_id"])
    assert saved["status"] == "succeeded", saved["data"].get("error")
    captions = saved["data"]["timeline"]["SubtitleTracks"][1]["SubtitleTrackClips"]
    assert [c["Content"] for c in captions] == ["choose red", "or blue"]
    assert [(c["TimelineIn"], c["TimelineOut"]) for c in captions] == [(34 / 30, 104 / 30), (104 / 30, 164 / 30)]
