"""操练场复用、输入门禁与恢复回归；真实事务配合隔离上游，执行 uv run --locked pytest tests/test_video_composition_playground.py。"""

from copy import deepcopy
import asyncio
import json
from pathlib import Path
from uuid import uuid4

import pytest

from server.video_composition import playground, service, store
from server.video_composition.schema import CompositionRequest, PlaygroundRequest
from .test_video_composition import finished, upstreams
from .template_wire import post_template

BASE = "/api/v1/video-compositions"


@pytest.fixture(autouse=True)
def sample_files(tmp_path, monkeypatch):
    """每例使用独立样本目录，不读取随包媒体和真实任务。"""
    monkeypatch.setattr(playground, "SAMPLES", tmp_path)


def sample(composition_case, composition_settings, monkeypatch, mode="standard", **overrides):
    """登记包含旧渲染产物的成功样本，确认新任务只复制准备结果。"""
    store.initialize_schema()
    request = deepcopy(composition_case["request"])
    request["callbackUrl"] = "https://notify.example.test/old-business"
    if mode != "standard":
        request.pop("text")
        request["materials"] = [{"fileUrl": "https://media.test/a.jpg", "type": "image"}] * 3
        if mode == "materials_voice":
            request["copy"] = composition_case["request"]["text"]
        else:
            request.pop("audioUrl")
            request["processRules"] = {"videoDuration": 8}
    request = CompositionRequest.model_validate(request).model_dump(mode="json", by_alias=True)
    segments = [{**item, "text_en": f"Sentence {item['segment_id']}.", "keyword_en": ""}
                for item in composition_case["segments"]] if mode != "materials_silent" else []
    prepared = {"duration_ms": 8000, "segmentation": {"segments": segments, "title_keyword": "",
                "title_en": "Example title", "title_keyword_en": ""},
                "matches": composition_case["matches"], "material_durations": [3, 3, 3],
                "template": composition_case["template"], "remotion_result": {"url": "https://old.test/overlay"},
                "timeline": {"old": True}, "ims_job_id": "old-job", "result": {"videoUrl": "https://old.test/video"},
                "match_callback_token": "old-token", **overrides}
    record = store.create(request, composition_settings.output())
    record = store.advance(record, "completed", status="succeeded", **prepared)
    # 基准请求的回调意图不能被新任务复制；源记录保持原样。
    (playground.SAMPLES / f"{mode}.json").write_text(json.dumps({key: record[key] for key in ("task_id", "status", "data")}))
    return record


@pytest.mark.parametrize("mode", ["standard", "materials_voice", "materials_silent"])
def test_playground_reuses_prepared_content(upstreams, client, composition_case, composition_settings, monkeypatch, mode):
    """三种完整样本都跳过成本调用，创建独立任务并由原 GET 返回 playground 成片。"""
    source = sample(composition_case, composition_settings, monkeypatch, mode)
    template = composition_case["template"]
    assert post_template(client, {**{key: template[key] for key in ("template_id", "name", "tracks", "effect_ids")},
                                  "avatar_preview": {"x": 15, "y": 70, "source": 2}}).status_code == 200
    monkeypatch.delenv("SEGMENT_MATCH_BASE_URL")
    monkeypatch.delenv("IMV_LLM_API_KEY")

    def unexpected(*args, **kwargs):
        """此入口不允许重新翻译或探测已准备的媒体。"""
        pytest.fail("操练场重复执行内容准备")

    monkeypatch.setattr(service, "translate", unexpected)
    monkeypatch.setattr(service.media, "material_durations", unexpected)
    monkeypatch.setattr(service.media, "video_duration", unexpected)
    response = client.post(f"{BASE}/playground", json={"mode": mode, "styleId": composition_case["request"]["styleId"]})
    assert response.status_code == 200, response.text
    task_id = response.json()["data"]
    assert task_id != source["task_id"] and response.headers["Location"] == f"{BASE}/{task_id}"
    result = finished(client, task_id)
    assert result["status"] == "succeeded", result
    assert result["result"]["videoUrl"].endswith(f"/imv/playground/{task_id}.mp4")
    saved = store.get(task_id)["data"]
    assert "avatar_preview" not in saved["template"]
    assert saved["playground"] == {"mode": mode, "source_task_id": source["task_id"]}
    assert saved["segmentation"] == source["data"]["segmentation"]
    assert saved["request"]["callbackUrl"] is None and "match_callback_token" not in saved
    assert saved["remotion_result"] is None and "old" not in saved["timeline"]
    assert saved["ims_job_id"] == "ims-job"
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == 0
    assert upstreams["posts"] == upstreams["gets"] == []
    assert store.get(source["task_id"])["data"]["remotion_result"] == source["data"]["remotion_result"]


@pytest.mark.parametrize("invalid", [{"mode": "bad"}, {"styleId": "bad"}, {"requestId": "bad"}, {"text": "不接受输入覆盖"}])
def test_playground_rejects_invalid_request(upstreams, client, composition_case, invalid):
    """非法模式、模板编号和多余字段不能生成任务。"""
    response = client.post(f"{BASE}/playground", json={"mode": "standard", "styleId": composition_case["request"]["styleId"], **invalid})
    assert response.status_code == 422
    assert store.pending([], 100) == [] and upstreams["submits"] == []


@pytest.mark.parametrize("condition", ["missing", "unfinished", "untranslated", "missing_keyword_en", "unmatched", "wrong_mode"])
def test_playground_requires_ready_sample(upstreams, client, composition_case, composition_settings, monkeypatch, condition):
    """缺样本、未完成、缺英文、缺匹配或错误模式都明确拒绝，不回退普通合成。"""
    if condition != "missing":
        overrides = {"segmentation": {"segments": composition_case["segments"]}} if condition == "untranslated" else {"matches": []} if condition == "unmatched" else {}
        source = sample(composition_case, composition_settings, monkeypatch, "materials_voice" if condition == "wrong_mode" else "standard", **overrides)
        if condition == "missing_keyword_en":
            source["data"]["segmentation"]["segments"][0].pop("keyword_en")
        if condition == "unfinished":
            source["status"] = "processing"
        (playground.SAMPLES / "standard.json").write_text(json.dumps({key: source[key] for key in ("task_id", "status", "data")}))
    response = client.post(f"{BASE}/playground", json={"mode": "standard", "styleId": composition_case["request"]["styleId"]})
    assert response.status_code == 409
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == 0 and upstreams["submits"] == []


@pytest.mark.anyio
async def test_playground_freezes_template_and_resumes(upstreams, composition_case, composition_settings, composition_runtime, monkeypatch):
    """入队后样本与模板变化不影响任务，恢复仍用固定快照且不会复用旧 IMS 句柄。"""
    from server.template.schema import TemplateSave
    from server.template.store import get_template, save_template

    source = sample(composition_case, composition_settings, monkeypatch)
    original = get_template(composition_case["request"]["styleId"])
    chosen = save_template(TemplateSave.model_validate({**original.model_dump(include=set(TemplateSave.model_fields)),
                                                       "template_id": None, "name": "新选择的模板"}))
    payload = PlaygroundRequest(mode="standard", styleId=chosen.template_id)
    record = await composition_runtime.accept_playground(payload, "http://testserver")
    before = deepcopy(record["data"]["template"])
    assert before["name"] == "新选择的模板"
    assert record["data"]["request"]["styleId"] != source["data"]["request"]["styleId"]
    template = get_template(payload.style_id)
    save_template(TemplateSave.model_validate({**template.model_dump(include=set(TemplateSave.model_fields)), "name": "修改后的模板"}))
    (playground.SAMPLES / "standard.json").unlink()
    assert record["data"]["playground"]["source_task_id"] == source["task_id"]
    await composition_runtime._execute(store.get(record["task_id"]))
    saved = store.get(record["task_id"])
    assert saved["status"] == "succeeded", saved["data"].get("error")
    assert saved["data"]["template"] == before
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == 0


@pytest.mark.parametrize("mode", ["standard", "materials_voice", "materials_silent"])
def test_playground_retry_returns_existing_task(upstreams, client, composition_case, composition_settings, monkeypatch, mode):
    """丢失首次响应后用原 ID 重试，返回原任务及 Location，不依赖后来删除的样本或模板。"""
    sample(composition_case, composition_settings, monkeypatch, mode)
    payload = {"mode": mode, "styleId": composition_case["request"]["styleId"], "requestId": str(uuid4())}
    first = client.post(f"{BASE}/playground", json=payload)
    assert first.status_code == 200, first.text
    task_id = first.json()["data"]
    assert finished(client, task_id)["status"] == "succeeded"
    before = store.get(task_id)
    (playground.SAMPLES / f"{mode}.json").unlink()

    def unexpected(*args, **kwargs):
        """重试读取持久化结果，不再冻结模板或校验已变化的渲染环境。"""
        pytest.fail("幂等重试不应重新准备任务")

    monkeypatch.setattr(service, "get_template", unexpected)
    monkeypatch.setattr(service, "render_preflight", unexpected)
    retry = client.post(f"{BASE}/playground", json=payload)
    assert retry.status_code == 200 and retry.json() == first.json()
    assert retry.headers["Location"] == first.headers["Location"] == f"{BASE}/{task_id}"
    assert store.get(task_id) == before
    for changes in ({"mode": "materials_silent" if mode != "materials_silent" else "standard"}, {"styleId": str(uuid4())}):
        conflict = client.post(f"{BASE}/playground", json={**payload, **changes})
        assert conflict.status_code == 409
        assert conflict.json()["detail"] == "该操练场请求 ID 已用于其他样本或模板"
    assert len(upstreams["submits"]) == 1


@pytest.mark.parametrize("with_key", [False, True])
def test_playground_new_submission_gets_new_task(upstreams, client, composition_case, composition_settings, monkeypatch, with_key):
    """旧客户端不带键及新客户端换键都可主动创建下一条视频，不能按样本和模板去重。"""
    sample(composition_case, composition_settings, monkeypatch)
    ids = []
    for _ in range(2):
        payload = {"mode": "standard", "styleId": composition_case["request"]["styleId"]}
        if with_key:
            payload["requestId"] = str(uuid4())
        response = client.post(f"{BASE}/playground", json=payload)
        assert response.status_code == 200, response.text
        ids.append(response.json()["data"])
        assert finished(client, ids[-1])["status"] == "succeeded"
    assert ids[0] != ids[1] and len(upstreams["submits"]) == 2


@pytest.mark.anyio
@pytest.mark.parametrize("other_runtime", [False, True])
async def test_playground_concurrent_retry_and_restart(upstreams, composition_case, composition_settings, composition_runtime, monkeypatch, other_runtime):
    """并发受理由内存锁与数据库主键共同去重，重启后仍返回原 ID，且不覆盖首次凭据。"""
    from threading import Barrier

    source = sample(composition_case, composition_settings, monkeypatch)
    payload = PlaygroundRequest(mode="standard", styleId=composition_case["request"]["styleId"], requestId=uuid4())
    second = service.Runtime() if other_runtime else composition_runtime
    config = service.ClientSettings(**composition_settings.model_dump())
    changed_config = config.model_copy(update={"ims_access_key_id": service.SecretStr("other-client")})
    if other_runtime:
        barrier = Barrier(2)
        original_create = store.create

        def simultaneous_create(*args, **kwargs):
            """两个实例先各自完成预查，再一起落库，确保覆盖唯一键冲突分支。"""
            barrier.wait(timeout=5)
            return original_create(*args, **kwargs)

        monkeypatch.setattr(store, "create", simultaneous_create)
    try:
        first, retry = await asyncio.wait_for(asyncio.gather(
            composition_runtime.accept_playground(payload, "http://testserver", config=config),
            second.accept_playground(payload, "http://testserver", config=changed_config),
        ), timeout=10)
        assert first["task_id"] == retry["task_id"]
        task_id = first["task_id"]
        assert [record["task_id"] for record in store.pending([source["task_id"]], 10)] == [task_id]
        if other_runtime:
            assert (task_id in composition_runtime.client_configs) != (task_id in second.client_configs)
        else:
            assert composition_runtime.client_configs[task_id] == config
        owner = composition_runtime if task_id in composition_runtime.client_configs else second
        await owner._execute(store.get(task_id))
        assert store.get(task_id)["status"] == "succeeded"
        fresh = service.Runtime()
        try:
            restored = await fresh.accept_playground(payload, "http://testserver", config=changed_config)
            assert restored["task_id"] == task_id and restored["status"] == "succeeded"
            assert fresh.client_configs == {}
        finally:
            await fresh.close()
        assert len(upstreams["submits"]) == 1
    finally:
        if other_runtime:
            await second.close()


def test_playground_rejected_submission_can_retry_key(upstreams, client, composition_case, composition_settings, monkeypatch):
    """受理前的环境故障不占用幂等键；环境恢复后相同请求可创建一次任务。"""
    source = sample(composition_case, composition_settings, monkeypatch)
    payload = {"mode": "standard", "styleId": composition_case["request"]["styleId"], "requestId": str(uuid4())}
    preflight = service.render_preflight

    def unavailable(*args):
        """模拟依赖暂不可用，不产生外部请求。"""
        raise RuntimeError("unavailable")

    monkeypatch.setattr(service, "render_preflight", unavailable)
    assert client.post(f"{BASE}/playground", json=payload).status_code == 503
    assert store.pending([source["task_id"]], 10) == [] and upstreams["submits"] == []
    monkeypatch.setattr(service, "render_preflight", preflight)
    retry = client.post(f"{BASE}/playground", json=payload)
    assert retry.status_code == 200, retry.text
    assert finished(client, retry.json()["data"])["status"] == "succeeded"
    assert len(upstreams["submits"]) == 1


@pytest.mark.parametrize("mode", ["standard", "materials_voice", "materials_silent"])
def test_bundled_sample_needs_no_source_database(monkeypatch, mode):
    """三个随包样本中英文完整，换库部署无需任务 ID 配置，也不读取来源任务。"""
    monkeypatch.setattr(playground, "SAMPLES", Path(playground.__file__).with_name("playground_samples"))
    monkeypatch.setattr(store, "get", lambda *args: pytest.fail("固定样本不应查询来源任务"))
    style_id = uuid4()
    prepared = playground.prepared_sample(PlaygroundRequest(mode=mode, styleId=style_id))
    assert prepared["request"]["styleId"] == str(style_id) and prepared["request"]["callbackUrl"] is None
    assert prepared["request"]["compositionMode"] == prepared["playground"]["mode"] == mode
    assert prepared["segmentation"]["title_en"]
    if mode == "standard":
        assert len(prepared["matches"]) == len(prepared["segmentation"]["segments"]) > 0
    else:
        assert prepared["request"]["videoUrl"] is None
        assert len(prepared["material_durations"]) == len(prepared["request"]["materials"]) > 0
        assert sum(prepared["material_durations"]) >= prepared["duration_ms"] / 1000
        assert bool(prepared["segmentation"]["segments"]) == (mode == "materials_voice")
    assert set(prepared) == {"request", "duration_ms", "segmentation", "playground",
                             "matches" if mode == "standard" else "material_durations"}


@pytest.mark.parametrize("mode", ["materials_voice", "materials_silent"])
def test_bundled_material_samples_render_through_playground(upstreams, client, composition_case, monkeypatch, mode):
    """实际随包纯素材样本走 POST/GET、顺序铺满、裁尾与转存；隔离云服务并禁止重复内容准备。"""
    monkeypatch.setattr(playground, "SAMPLES", Path(playground.__file__).with_name("playground_samples"))
    prepared = playground.prepared_sample(PlaygroundRequest(mode=mode, styleId=composition_case["request"]["styleId"]))
    duration = prepared["duration_ms"] / 1000
    upstreams["render_duration"] = duration
    monkeypatch.delenv("SEGMENT_MATCH_BASE_URL")
    monkeypatch.delenv("IMV_LLM_API_KEY")

    def unexpected(*args, **kwargs):
        """初始化后的样本只允许走渲染，不重新请求翻译或媒体探测。"""
        pytest.fail("随包样本不应重复内容准备")

    monkeypatch.setattr(service, "translate", unexpected)
    monkeypatch.setattr(service.media, "material_durations", unexpected)
    monkeypatch.setattr(service.media, "video_duration", unexpected)
    response = client.post(f"{BASE}/playground", json={"mode": mode, "styleId": composition_case["request"]["styleId"]})
    assert response.status_code == 200, response.text
    task_id = response.json()["data"]
    assert task_id != prepared["playground"]["source_task_id"]
    assert response.headers["Location"] == f"{BASE}/{task_id}"
    result = finished(client, task_id)
    assert result["status"] == "succeeded", result
    assert result["result"]["durationSeconds"] == duration
    assert result["result"]["videoUrl"].endswith(f"/imv/playground/{task_id}.mp4")
    data = store.get(task_id)["data"]
    assert data["request"] == prepared["request"] and data["segmentation"] == prepared["segmentation"]
    assert data["playground"] == prepared["playground"]
    timeline = data["timeline"]
    assert json.loads(upstreams["submits"][0]["timeline"]) == timeline
    assert len(timeline["VideoTracks"]) == 1
    clips = timeline["VideoTracks"][0]["VideoTrackClips"]
    assert [clip["MediaURL"] for clip in clips] == [item["fileUrl"] for item in prepared["request"]["materials"]]
    assert clips[0]["TimelineIn"] == 0 and clips[-1]["TimelineOut"] == duration
    assert all(first["TimelineOut"] == second["TimelineIn"] for first, second in zip(clips, clips[1:]))
    assert all({"Type": "Volume", "Gain": 0} in clip["Effects"] for clip in clips)
    audio = [clip for track in timeline["AudioTracks"] for clip in track["AudioTrackClips"]]
    if mode == "materials_voice":
        assert len(audio) == 1 and audio[0]["MediaURL"] == prepared["request"]["audioUrl"]
        assert audio[0]["In"] == 0 and audio[0]["Out"] == duration
        assert len(timeline["SubtitleTracks"]) == 3  # 标题、字幕及已有模板的气泡。
    else:
        assert len(clips) == 1 and audio == []
        assert len(timeline["SubtitleTracks"]) == 2  # 只有模板标题及气泡，没有字幕。
    assert upstreams["asr_calls"] == upstreams["segment_calls"] == 0
    assert upstreams["posts"] == upstreams["gets"] == upstreams["audio_probes"] == []
    assert "matches" not in data and data["request"]["callbackUrl"] is None
