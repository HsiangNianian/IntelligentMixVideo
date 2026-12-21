"""分段混剪的 HTTP 契约、分组裁剪、音画同步和恢复。运行 uv run --locked pytest tests/test_video_composition_segmented.py。"""

import asyncio
import json
from functools import partial
import shutil
import subprocess
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import select

from server.segmentation import segment, segmentation
from server.template.schema import TemplateSave
from server.template.store import get_template, save_template
from server.video_composition import media, public_http, segmented, service, store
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
    durations = {"start.wav": "1.123", "red.wav": "2.341", "blue.wav": "2.012", "end.wav": "1.500",
                 "image.wav": "1.001", "pair.wav": "2.133"}
    video_lengths = {"start.mp4": 2, "red.mp4?token=a%2Fb": 5, "blue.mp4": 0.784, "extra.mp4": 8, "end.mp4": 2}

    async def probe(url, timeout, *options):
        """模拟有效音频流，容器时长有意与配音不同。"""
        upstreams["audio_probes"].append(url)
        assert options[:2] == ("-select_streams", "a:0")
        return {"streams": [{"duration": durations[url.removeprefix(URL)]}], "format": {"duration": "100"}}

    async def video(url, timeout, *, segmented=False):
        """多余的备用素材未登记，若越组探测会失败。"""
        assert segmented
        return video_lengths[url.removeprefix(URL)]

    monkeypatch.setattr(public_http, "client", lambda timeout: service.httpx.AsyncClient(timeout=timeout))
    monkeypatch.setattr(media, "public_probe_json", probe)
    monkeypatch.setattr(media, "video_duration", video)
    monkeypatch.setattr(service, "segment", segment)
    monkeypatch.setattr(segmentation.punctuation, "restore", lambda text, *, deadline: text)
    model = MagicMock()
    model.return_value.__enter__.return_value.chat.completions.create.return_value = SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content='{"keywords":{},"title_keyword":"商品"}'))])
    monkeypatch.setattr(segmentation, "OpenAI", model)
    return video_lengths


@pytest.fixture
def transition_template(composition_case):
    """在共享样例上启用原生转场，验证 TC 保留普通切点并避开定格。"""
    template = composition_case["template"]
    transition = "transition/normal/simplezoom"
    template["tracks"].append(template_track("transition", transition=transition))
    template["effect_ids"].append(transition)
    return save_template(TemplateSave.model_validate({k: template[k] for k in ("template_id", "name", "tracks", "effect_ids")}))


@pytest.mark.parametrize("animated", [False, True])
def test_segmented_composition(upstreams, sources, client, body, animated, monkeypatch, transition_template):
    """启用匹配服务时两种包装均跳过匹配，各组跟随配音毫秒边界，终态可查询并回调。"""
    saved = transition_template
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


def mock_public_http(monkeypatch, response, addresses=("93.184.216.34",)):
    """隔离 DNS 与 HTTP 传输，保留地址校验、请求构建、流式读取及 FFprobe 文件输入。"""
    records = [(None, None, None, "", (address, 443)) for address in addresses]
    monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo", AsyncMock(return_value=records))
    send = MagicMock(return_value=response)
    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(send)))
    return send


@pytest.mark.anyio
@pytest.mark.parametrize("failure", ["dns", "redirect", "size"])
async def test_segmented_probe_rejects_invalid_sources(monkeypatch, failure):
    """混合解析不发请求，重定向不跟随，无长度响应超限中止，均不启动 FFprobe。"""
    addresses = ["93.184.216.34"]
    if failure == "dns":
        addresses.append("127.0.0.1")
    response = (httpx.Response(302, headers={"Location": URL + "other"}) if failure == "redirect"
                else httpx.Response(200, stream=httpx.ByteStream(b"oversize")))
    send = mock_public_http(monkeypatch, response, addresses)
    monkeypatch.setattr(media, "MAX_PROBE_BYTES", 4)
    probe = AsyncMock()
    monkeypatch.setattr(media, "ffprobe_json", probe)
    with pytest.raises(CompositionError) as error:
        await media.video_duration(URL + "source.mp4", 3, segmented=True)
    assert error.value.error["code"] == "material_probe_failed"
    assert send.call_count == (0 if failure == "dns" else 1)
    probe.assert_not_awaited()


@pytest.mark.anyio
async def test_segmented_callback_rechecks_dns(monkeypatch, body, composition_runtime):
    """终态投递前重新检查回调域名，解析到非公网则不发送，任务仍可查询。"""
    store.initialize_schema()
    request, prepared = segmented.SegmentedRequest.model_validate(body).snapshot()
    record = store.create(request.model_dump(by_alias=True, mode="json"), {}, prepared=prepared)
    error = CompositionError("audio_probe_failed", "配音读取失败", "assembling")
    failed = store.advance(record, "failed", status="failed", error=error.error)
    send = mock_public_http(monkeypatch, httpx.Response(204), addresses=["::1"])
    await composition_runtime._notify(failed)
    asyncio.get_running_loop().getaddrinfo.assert_awaited_once()
    send.assert_not_called()
    saved = store.get(record["task_id"])
    assert saved["status"] == "failed" and saved["data"]["notification_status"] == "pending"
    assert saved["data"]["notification_attempts"] == 1


@pytest.mark.anyio
@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="需要 FFmpeg 和 FFprobe")
async def test_exact_frame_durations_do_not_consume_backup(tmp_path, monkeypatch):
    """三个 31 帧镜头恰好覆盖 3.1 秒。逐镜取六位秒数会少一微秒，导致错误读取备用素材。"""
    path = tmp_path / "31frames.mp4"
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=s=64x64:r=30",
        "-frames:v", "31", "-c:v", "mpeg4", str(path),
    ], check=True, timeout=10)
    send = mock_public_http(monkeypatch, httpx.Response(200, stream=httpx.ByteStream(path.read_bytes())))
    monkeypatch.setattr(segmented, "audio_duration_ms", AsyncMock(side_effect=[1000, 3100, 1000]))
    video = {"type": "video", "material_url": URL + "31frames.mp4?token=a%2Fb"}
    groups = [{"audio": "voice", "materials": [video] * count} for count in (1, 3, 1)]
    groups[1]["materials"].append({"type": "video", "material_url": URL + "unused.mp4"})
    plan = await segmented.plan_groups(groups, 5, 30)
    assert plan["material_durations"] == [1, 1.033333, 1.033334, 1.033333, 1]
    send.assert_called_once()
    request = send.call_args.args[0]
    assert request.url.host == "93.184.216.34" and request.url.raw_path == b"/31frames.mp4?token=a%2Fb"
    assert request.headers["host"] == request.extensions["sni_hostname"] == "media.example.test"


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
    mock_public_http(monkeypatch, httpx.Response(200, stream=httpx.ByteStream(path.read_bytes())))
    assert await segmented.audio_duration_ms(URL + "two.mka", 5) == 1001


@pytest.mark.anyio
@pytest.mark.parametrize("stream,count,expected", [
    ({"start_time": "1.5", "tags": {"DURATION-eng": "00:00:02.501900000"}}, 2, 1001),
    ({"duration": "N/A"}, 1, 2133),
    ({"duration": "N/A"}, 2, None),
])
async def test_narration_duration_fallback(monkeypatch, stream, count, expected):
    """标签扣除轨道偏移，只有确认文件仅含这条音轨时才能用容器时长。"""
    probe = {"streams": [stream], "format": {"nb_streams": count, "duration": "2.133"}}
    monkeypatch.setattr(media, "public_probe_json", AsyncMock(return_value=probe))
    if expected is None:
        with pytest.raises(CompositionError) as error:
            await segmented.audio_duration_ms(URL + "voice.mka", 5)
        assert error.value.error["code"] == "audio_probe_failed"
    else:
        assert await segmented.audio_duration_ms(URL + "voice.mka", 5) == expected


@pytest.mark.parametrize("mode", [3, 4])
def test_segmented_freeze_keeps_narration_without_callback(upstreams, sources, client, body, monkeypatch, mode, transition_template):
    """片头、片尾和中段 99 毫秒缺口均定格，不读备用、不裁配音，也不与 IMS 转场冲突。"""
    monkeypatch.delenv("SEGMENT_MATCH_BASE_URL")
    del body["callbackUrl"]
    body["materialEditType"] = mode
    sources.update({"start.mp4": 1.122, "blue.mp4": 1.913, "end.mp4": 1.37})
    del sources["extra.mp4"]
    response = client.post(BASE + "/segmented", json=body)
    assert response.status_code == 200
    task_id = response.json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    saved = store.get(task_id)["data"]
    assert not saved["request"].get("callbackUrl") and not upstreams["notifications"]
    timeline = json.loads(upstreams["submits"][0]["timeline"])
    clips = timeline["VideoTracks"][0]["VideoTrackClips"]
    voices = timeline["AudioTracks"][0]["AudioTrackClips"]
    assert len(clips) == len(voices) == 4
    assert [c["TimelineOut"] for c in clips] == [v["TimelineOut"] for v in voices] == [1.123, 3.464, 5.476, 6.976]
    for index, source, gap in [(0, 1.122, 0.001), (2, 1.913, 0.099), (3, 1.37, 0.13)]:
        assert clips[index]["Out"] == source
        assert {"Type": "FreezeFrame", "Duration": gap} in clips[index]["Effects"]
    assert not any(e["Type"] == "DLTransition" for c in clips for e in c["Effects"])


@pytest.mark.parametrize("mode", [3, 4])
def test_segmented_slow_and_loop(upstreams, sources, client, body, mode):
    """缺一秒只慢放末条，超过一秒从本组最后一条的零点反复取用，最后一次精确裁短。"""
    body["materialEditType"] = mode
    sources.update({"red.mp4?token=a%2Fb": 1.341, "blue.mp4": 0.5, "extra.mp4": 0.4})
    body["subdivisions"][0]["materials"].pop()
    response = client.post(BASE + "/segmented", json=body)
    assert response.status_code == 200
    assert finished(client, response.json()["data"])["status"] == "succeeded"
    timeline = json.loads(upstreams["submits"][0]["timeline"])
    clips = timeline["VideoTracks"][0]["VideoTrackClips"]
    assert clips[1]["Out"] == 1.341
    assert clips[1]["Speed"] == pytest.approx(1.341 / 2.341)
    assert [c["MediaURL"].removeprefix(URL) for c in clips[2:]] == ["blue.mp4"] + ["extra.mp4"] * 4 + ["end.mp4"]
    assert [c["Out"] for c in clips[3:-1]] == pytest.approx([0.4, 0.4, 0.4, 0.312])
    assert all(c["In"] == 0 and {"Type": "Volume", "Gain": 0} in c["Effects"] for c in clips)
    assert all(a["TimelineOut"] == b["TimelineIn"] for a, b in zip(clips, clips[1:]))
    assert clips[-1]["TimelineIn"] == timeline["AudioTracks"][0]["AudioTrackClips"][-1]["TimelineIn"] == 5.476


@pytest.mark.parametrize("mode", [3, 4])
def test_segmented_minimum_speed(upstreams, sources, client, body, mode):
    """两组末镜均为 80 毫秒，补到 800 毫秒用 0.1 倍速，补到 801 毫秒才定格。"""
    body["materialEditType"] = mode
    sources.update({"red.mp4?token=a%2Fb": 1.541, "unused.mp4": 0.08, "blue.mp4": 1.211, "extra.mp4": 0.08})
    response = client.post(BASE + "/segmented", json=body)
    assert response.status_code == 200
    assert finished(client, response.json()["data"])["status"] == "succeeded"
    timeline = json.loads(upstreams["submits"][0]["timeline"])
    clips = timeline["VideoTracks"][0]["VideoTrackClips"]
    assert clips[2]["Out"] == clips[4]["Out"] == 0.08
    assert clips[2]["Speed"] == 0.1
    assert {"Type": "FreezeFrame", "Duration": 0.721} in clips[4]["Effects"]
    assert [clips[i]["TimelineOut"] for i in (2, 4)] == [3.464, 5.476]


@pytest.mark.parametrize("source,expected", [(2.141, "freeze"), (2.140, "slow"), (1.340, "loop")])
@pytest.mark.anyio
async def test_segmented_fill_thresholds(sources, body, source, expected):
    """逐毫秒验证 200 毫秒定格、201 毫秒慢放、1001 毫秒循环，头尾长缺口一律定格。"""
    sources.update({"red.mp4?token=a%2Fb": source, "end.mp4": 0.25})
    body["subdivisions"][0]["materials"].pop()
    _, prepared = segmented.SegmentedRequest.model_validate(body).snapshot()
    plan = await segmented.plan_groups(prepared["segmented"]["groups"], 5, 30)
    fills = plan["material_fills"]
    assert [item["mode"] for item in fills] == [expected, "freeze"]
    assert sum(plan["material_durations"][:fills[1]["index"]]) == pytest.approx(5.476)
    assert plan["material_durations"][-1] == 1.5


@pytest.mark.anyio
async def test_segmented_still_and_bounded_loop(sources, body, monkeypatch):
    """图片可直接延长。极短备用视频达到循环预算后定格，避免镜头数无界增长。"""
    body["subdivisions"][0]["materials"] = [{"type": "image", "materialUrl": URL + "one.jpg", "duration": 0.5}]
    sources.update({"blue.mp4": 0.5, "extra.mp4": 0.1})
    monkeypatch.setattr(segmented, "MAX_LOOP_CLIPS", 2)
    _, prepared = segmented.SegmentedRequest.model_validate(body).snapshot()
    plan = await segmented.plan_groups(prepared["segmented"]["groups"], 5, 30)
    assert plan["material_durations"] == [1.123, 2.341, 0.5, 0.1, 0.1, 1.312, 1.5]
    assert plan["material_fills"][-1] == {"index": 5, "source_duration": 0.1, "mode": "freeze"}


@pytest.mark.parametrize("failure", ["video", "audio"])
def test_segmented_bad_media_stops_before_render(upstreams, sources, client, body, failure, monkeypatch):
    """不能用定格或循环掩盖不可用的媒体，错误仍通过查询和通知返回。"""
    if failure == "video":
        sources["red.mp4?token=a%2Fb"] = 0
    else:
        monkeypatch.setattr(media, "public_probe_json", AsyncMock(return_value={"streams": [], "format": {"duration": 5}}))
    response = client.post(BASE + "/segmented", json=body)
    assert response.status_code == 200
    result = finished(client, response.json()["data"])
    assert result["status"] == "failed"
    assert result["error"]["code"] == ("material_probe_failed" if failure == "video" else "audio_probe_failed")
    assert not upstreams["submits"] and upstreams["notification_entered"].wait(5)
    assert upstreams["notifications"][0]["body"]["status"] == "failed"


def test_leading_question_mark_stays_in_its_group(sources, client, body):
    """组首问号不能被中文标点切点移到上一段配音。"""
    del body["copy"]
    body["subdivisions"][1]["subdivisionCopy"] = "？蓝色款"
    response = client.post(BASE + "/segmented", json=body)
    assert response.status_code == 200
    task_id = response.json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    captions = store.get(task_id)["data"]["timeline"]["SubtitleTracks"][1]["SubtitleTrackClips"]
    assert [clip["Content"] for clip in captions] == ["红色款", "？蓝色款"]


def test_legacy_dispatcher_cannot_take_segmented_work(template_db, body):
    """新调度器能恢复各阶段，旧调度器按原状态筛选时不能取得分段任务或其待发通知。"""
    store.initialize_schema()
    request, prepared = segmented.SegmentedRequest.model_validate(body).snapshot()
    record = store.create(request.model_dump(by_alias=True, mode="json"), {}, prepared=prepared)
    for status in ("queued", "processing", "failed"):
        if status != "queued":
            record = store.advance(record, "template" if status == "processing" else "failed", status=status)
        assert [item["status"] for item in store.pending([], 1)] == [status]
        assert store.get(record["task_id"])["status"] == status
        with template_db.connect() as connection:
            legacy = store.tasks.c.status.in_(("queued", "processing", "failed", "succeeded"))
            assert not connection.execute(select(store.tasks.c.task_id).where(legacy)).all()
    claimed = store.notification_status(record, "sending")
    assert record["task_id"] not in store.finished_tasks()
    store.notification_status(claimed, "sent")
    assert record["task_id"] in store.finished_tasks()


@pytest.mark.parametrize("invalid", ["punctuation", "groups", "materials", "total"])
def test_invalid_segmented_input_never_queues(upstreams, sources, client, body, template_db, invalid):
    """中段没有正文、组数或单组及合计素材超限时，即使没有旧版 copy 也须在入队前拒绝。"""
    del body["copy"]
    group = body["subdivisions"][0]
    if invalid == "punctuation":
        group["subdivisionCopy"] = " \n……！？。 "
    elif invalid == "groups":
        body["subdivisions"] = [group] * 101
    elif invalid == "materials":
        group["materials"] = group["materials"][:1] * 51
    else:
        group["materials"] *= 25
        body["subdivisions"] = [group] * 10 + [body["subdivisions"][1]]
    response = client.post(BASE + "/segmented", json=body)
    assert response.status_code == 422 and URL not in response.text
    with template_db.connect() as connection:
        assert not connection.execute(select(store.tasks.c.task_id)).all()
    assert not upstreams["audio_probes"]


@pytest.mark.anyio
@pytest.mark.parametrize("with_key", [True, False])
async def test_concurrent_segmented_submissions(composition_runtime, body, with_key):
    """两次并发受理仅在使用同一请求 ID 时去重，未传 ID 时允许主动重复创作。"""
    store.initialize_schema()
    if with_key:
        body["requestId"] = str(uuid4())
    payload = segmented.SegmentedRequest.model_validate(body)
    records = await asyncio.gather(*(composition_runtime.accept_segmented(payload, "http://testserver", body)
                                     for _ in range(2)))
    assert len({item["task_id"] for item in records}) == len(store.pending([], 2)) == (1 if with_key else 2)


def test_segmented_retry_reuses_snapshot(upstreams, sources, client, body, template_db, monkeypatch):
    """丢失响应后同键重放复用原任务，不重读映射，不重投或重复通知，换文案返回冲突。"""
    legacy = "a" * 24
    monkeypatch.setenv("IMV_SEGMENTED_STYLE_MAP", json.dumps({legacy: body["styleId"]}))
    body.update(styleId=legacy, requestId=str(uuid4()))
    first = client.post(BASE + "/segmented", json=body)
    assert first.status_code == 200
    task_id = first.json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    assert upstreams["notification_entered"].wait(5)
    monkeypatch.delenv("IMV_SEGMENTED_STYLE_MAP")
    retry = client.post(BASE + "/segmented", json=body)
    assert retry.status_code == 200 and retry.json() == first.json()
    assert retry.headers["Location"] == first.headers["Location"] == f"{BASE}/{task_id}"
    conflict = client.post(BASE + "/segmented", json={**body, "title": "换标题"})
    assert conflict.status_code == 409
    with template_db.connect() as connection:
        assert connection.execute(select(store.tasks.c.task_id)).scalars().all() == [task_id]
    assert len(upstreams["submits"]) == len(upstreams["notifications"]) == 1


@pytest.mark.parametrize("bad", [
    {"subdivisions": []}, {"openAudio": "file:///private/test.wav"}, {"materialEditType": 1},
    {"openAudio": "https://127.0.0.1/start.wav"}, {"endVideo": "http://[::1]/end.mp4"},
    {"callbackUrl": "http://localhost/notify"}, {"backgroundMusic": "http://10.0.0.1/music.mp3"},
    {"endVideo": ""}, {"copy": "不匹配"}, {"styleId": "a" * 24},
    {"copy": "看一看一看", "subdivisions": [{"subdivisionCopy": "看一看", "subdivisionAudioUrl": URL + "one.wav",
                                       "materials": [{"materialUrl": URL + "one.mp4"}]}]},
    {"subdivisions": [{"subdivisionCopy": "商品", "subdivisionAudioUrl": URL + "one.wav", "materials": []}]},
])
def test_invalid_group_request_does_not_queue(sources, client, body, bad, template_db):
    """缺媒体、错类型、无法拆分的旧文案、未知映射在入队前拒绝，不能污染任务表。"""
    response = client.post(BASE + "/segmented", json={**body, **bad})
    assert response.status_code == 422 and URL not in response.text
    with template_db.connect() as connection:
        assert not connection.execute(select(store.tasks.c.task_id)).all()


@pytest.mark.anyio
@pytest.mark.parametrize("saved", [False, True])
async def test_resume_interrupted_probe(upstreams, sources, composition_runtime, body, monkeypatch, saved):
    """计划落库前中断允许重探，落库后中断直接复用，均只提交一次 IMS。"""
    store.initialize_schema()
    request, prepared = segmented.SegmentedRequest.model_validate(body).snapshot()
    record = await composition_runtime.accept(request, "http://testserver", body, prepared=prepared)
    job = service.Job(composition_runtime, record, composition_runtime.settings)
    with monkeypatch.context() as patch:
        if saved:
            original = job.save

            async def interrupt(stage, **data):
                """模拟媒体计划已经落库、尚未调用切片服务时退出。"""
                if stage == "segmentation":
                    raise asyncio.CancelledError
                await original(stage, **data)

            patch.setattr(job, "save", interrupt)
        else:
            patch.setattr(service, "plan_groups", AsyncMock(side_effect=asyncio.CancelledError))
        with pytest.raises(asyncio.CancelledError):
            await job.prepare()
    interrupted = store.get(record["task_id"])
    assert interrupted["stage"] == "template" and ("narration" in interrupted["data"]) == saved
    await composition_runtime._execute(interrupted)
    assert store.get(record["task_id"])["status"] == "succeeded"
    assert len(upstreams["audio_probes"]) == 4 and len(upstreams["submits"]) == 1


@pytest.mark.anyio
async def test_resume_segmented_plan(upstreams, sources, composition_runtime, body, monkeypatch):
    """恢复不再探测媒体，空头尾仍有音画，两个无标点英文分组各自按配音时长显示。"""
    store.initialize_schema()
    del body["copy"]
    sources["end.mp4"] = 1.37
    body["subdivisions"][0]["subdivisionCopy"] = "choose red"
    body["subdivisions"][1]["subdivisionCopy"] = "or blue"
    request, prepared = segmented.SegmentedRequest.model_validate(body).snapshot()
    record = await composition_runtime.accept(request, "http://testserver", body, prepared=prepared)
    job = service.Job(composition_runtime, store.get(record["task_id"]), composition_runtime.settings)
    await job.prepare()
    assert job.record["stage"] == "assembling"
    monkeypatch.setattr(media, "public_probe_json", AsyncMock(side_effect=AssertionError("重复探测")))
    monkeypatch.setattr(media, "video_duration", AsyncMock(side_effect=AssertionError("重复探测")))
    await composition_runtime._execute(store.get(record["task_id"]))
    saved = store.get(record["task_id"])
    assert saved["status"] == "succeeded", saved["data"].get("error")
    ending = saved["data"]["timeline"]["VideoTracks"][0]["VideoTrackClips"][-1]
    assert ending["Out"] == 1.37 and {"Type": "FreezeFrame", "Duration": 0.13} in ending["Effects"]
    captions = saved["data"]["timeline"]["SubtitleTracks"][1]["SubtitleTrackClips"]
    assert [c["Content"] for c in captions] == ["choose red", "or blue"]
    assert [(c["TimelineIn"], c["TimelineOut"]) for c in captions] == [(34 / 30, 104 / 30), (104 / 30, 164 / 30)]
