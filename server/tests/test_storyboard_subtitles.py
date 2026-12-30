"""分镜字幕 HTTP 回归，模型与浏览器隔离，使用临时数据库的真实模板和切片流程。

在仓库根目录运行 uv run --locked --project server pytest server/tests/test_storyboard_subtitles.py -v。
"""

import json
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import select

from server.segmentation import segmentation
from server.template.schema import TemplateSave
from server.template.store import save_template
from server.video_composition import store, subtitle_capacity
from server.video_composition.errors import CompositionError

from .conftest import remotion_track, seed_sprite
from .test_remotion_sprite_publish import another_version, published, published_sprite

URL = "/api/v1/video-compositions/storyboard-subtitles"


@pytest.fixture
def script(template_db, template_payload, mocker):
    """保存真实字幕槽位，隔离浏览器排版，单行八字扣除余量后最多六字。"""
    seed_sprite()
    template_payload["tracks"].append(remotion_track(text_target="subtitle", start=0))
    template = save_template(TemplateSave.model_validate(template_payload))
    mocker.patch.object(subtitle_capacity, "remotion_capacities", return_value=[8])
    return {"styleId": str(template.template_id), "shots": [
        {"text": "脆皮鸡翅，搭配饮料", "durationSeconds": 2},
        {"text": "新鲜牛肉汉堡", "durationSeconds": 2},
        {"text": "今天还有两杯冰可乐和一份薯条", "durationSeconds": 3},
        {"text": "外卖送到家", "durationSeconds": 2},
        {"text": "随时退", "durationSeconds": 2},
    ]}


@pytest.fixture
def keywords(monkeypatch, mocker):
    """只替换标点和提词的外部依赖，无需 ASR、IMS 或存储凭据。"""
    for key, value in {"BASE_URL": "https://example.test/v1", "API_KEY": "test", "MODEL": "test"}.items():
        monkeypatch.setenv("IMV_LLM_" + key, value)
    mocker.patch.object(segmentation.punctuation, "restore", side_effect=lambda text, **_: text)
    create = mocker.patch.object(segmentation, "OpenAI").return_value.__enter__.return_value.chat.completions.create
    reply = {"keywords": {"1": "鸡翅", "2": "不存在", "3": "牛肉汉堡"}, "title_keyword": "套餐"}
    create.return_value = SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=json.dumps(reply)))])
    return create


def test_shots_fit_before_keyword_extraction(client, template_db, script, keywords):
    """五镜十一秒，长句在提词前拆开，保留词、标题和每镜时间，不建合成任务。"""
    response = client.post(URL, json={**script, "title": "双人套餐"})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["durationSeconds"] == 11 and result["maxSegmentChars"] == 6
    assert result["templateRevision"] and result["titleKeywords"] == ["套餐"]
    cues = result["cues"]
    assert cues[:2] == [
        {"shotIndex": 0, "text": "脆皮鸡翅", "keywords": ["鸡翅"], "startSeconds": 0, "endSeconds": 1},
        {"shotIndex": 0, "text": "搭配饮料", "keywords": [], "startSeconds": 1, "endSeconds": 2},
    ]
    assert cues[2]["keywords"] == ["牛肉汉堡"]
    assert all(0 < len(c["text"]) <= 6 and c["startSeconds"] < c["endSeconds"] for c in cues)
    assert all(a["endSeconds"] == b["startSeconds"] for a, b in zip(cues, cues[1:]))
    for index, (begin, end) in enumerate([(0, 2), (2, 4), (4, 7), (7, 9), (9, 11)]):
        group = [c for c in cues if c["shotIndex"] == index]
        assert (group[0]["startSeconds"], group[-1]["endSeconds"]) == (begin, end)
        assert "".join(c["text"] for c in group) == script["shots"][index]["text"].replace("，", "")
    keywords.assert_called_once()
    request = json.loads(keywords.call_args.kwargs["messages"][1]["content"])
    assert [item["text"].strip().rstrip("，") for item in request["segments"]] == [c["text"] for c in cues]
    with template_db.connect() as connection:
        assert connection.execute(select(store.tasks.c.task_id)).first() is None


def test_silent_shots_advance_clock_without_cues(client, script, keywords):
    """头尾及中间空镜不出字也不丢时间，秒数按毫秒累计，问号和小数点保留。"""
    keywords.return_value.choices[0].message.content = json.dumps({"keywords": {"1": "3.5元"}})
    script["shots"] = [{"text": text, "durationSeconds": seconds} for text, seconds in
                       [("", 0.1), ("只要3.5元", 0.8), ("", 0.2), ("要吗？", 1.1), ("", 0.1)]]
    response = client.post(URL, json=script)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["durationSeconds"] == 2.3 and body["titleKeywords"] == []
    assert body["cues"] == [
        {"shotIndex": 1, "text": "只要3.5元", "startSeconds": 0.1, "endSeconds": 0.9, "keywords": ["3.5元"]},
        {"shotIndex": 3, "text": "要吗？", "startSeconds": 1.1, "endSeconds": 2.2, "keywords": []},
    ]


@pytest.mark.parametrize("shots", [
    [], [{"text": " ", "durationSeconds": 2}], [{"text": "第一镜\n第二镜", "durationSeconds": 2}],
    [{"text": "有效", "durationSeconds": 0.15}], [{"text": "超时", "durationSeconds": 301}] * 2,
    [{"text": "超长" * 300, "durationSeconds": 1}] * 34,
])
def test_invalid_shots_rejected_before_capacity(client, script, keywords, shots):
    """拒绝无口播、换行、时长或总字数越界，避免无效测量及模型费用。"""
    response = client.post(URL, json={**script, "shots": shots})
    assert response.status_code == 422 and response.json()["detail"]
    subtitle_capacity.remotion_capacities.assert_not_awaited()
    keywords.assert_not_called()


def test_template_errors_skip_model(client, script, keywords):
    """模板不存在、放不下一字、测量服务不可用时保持状态码，不能无提示回退。"""
    assert client.post(URL, json={**script, "styleId": str(uuid4())}).status_code == 404
    subtitle_capacity.remotion_capacities.return_value = [0]
    assert client.post(URL, json=script).status_code == 422
    subtitle_capacity.remotion_capacities.side_effect = CompositionError("subtitle_capacity_unavailable", "尺寸测量失败", "template")
    response = client.post(URL, json=script)
    assert response.status_code == 503 and response.json() == {"detail": "尺寸测量失败"}
    keywords.assert_not_called()


@pytest.mark.parametrize(("failure", "status"), [(TimeoutError(), 504), (RuntimeError("private-details"), 502)])
def test_model_error_does_not_return_partial_cues(client, script, keywords, failure, status):
    """提词失败返回安全错误，端侧不能误用未提词的半成品。"""
    keywords.side_effect = failure
    response = client.post(URL, json=script)
    assert response.status_code == status
    assert list(response.json()) == ["detail"] and response.json()["detail"]
    assert "private-details" not in response.text


def test_mixed_language_uses_visible_punctuation(client, script, keywords):
    """英文切片保留撇号，按最终显示宽度断行，不能多占一字。"""
    subtitle_capacity.remotion_capacities.return_value = [11]
    keywords.return_value.choices[0].message.content = json.dumps({"keywords": {"2": "coming"}})
    script["shots"] = [{"text": "i'm coming来吧", "durationSeconds": 2}]
    response = client.post(URL, json=script)
    assert response.status_code == 200, response.text
    assert [cue["text"] for cue in response.json()["cues"]] == ["i'm", "coming来吧"]


@pytest.mark.parametrize("restored", ["仅售129950元", "仅售12，9950元"])
def test_grouped_price_stays_with_its_highlight(client, script, keywords, restored):
    """千分位与小数同属一笔价格，整笔移到下一行，展示与高亮同步清理逗号。"""
    segmentation.punctuation.restore.side_effect = lambda text, **_: restored
    subtitle_capacity.remotion_capacities.return_value = [10]
    keywords.return_value.choices[0].message.content = json.dumps({"keywords": {"2": "1,299.50"}})
    script["shots"] = [{"text": "仅售1,299.50元", "durationSeconds": 2}]
    response = client.post(URL, json=script)
    assert response.status_code == 200, response.text
    assert [(c["text"], c["keywords"]) for c in response.json()["cues"]] == [
        ("仅售", []), ("1299.50元", ["1299.50"]),
    ]


@pytest.mark.parametrize(("price", "limit"), [("9.99", 2), ("1,299.50", 6), ("1,234,567", 6)])
def test_price_must_fit_a_line(client, script, keywords, price, limit):
    """完整金额超过容量时在提词前拒绝，不能在小数点或千分位处分行。"""
    subtitle_capacity.remotion_capacities.return_value = [limit + 2]
    script["shots"] = [{"text": f"套餐{price}元", "durationSeconds": 2}]
    response = client.post(URL, json=script)
    assert response.status_code == 422 and "容量过小" in response.json()["detail"]
    keywords.assert_not_called()


@pytest.mark.parametrize("word", ["can't", "can’t"])
def test_contraction_moves_to_next_line_intact(client, script, keywords, word):
    """能独占一行的英文否定词保留直撇号或弯撇号，提词时看到的也是完整单词。"""
    keywords.return_value.choices[0].message.content = json.dumps({"keywords": {"2": word}})
    script["shots"] = [{"text": f"He {word} go.", "durationSeconds": 2}]
    response = client.post(URL, json=script)
    assert response.status_code == 200, response.text
    cues = response.json()["cues"]
    assert [cue["text"] for cue in cues] == ["He", word, "go"]
    assert cues[1]["keywords"] == [word]


def test_mixed_script_preserves_contraction_and_keyword(client, script, keywords):
    """混排仍计算词内撇号的展示宽度，正文和关键词不能把 can't 改成 cant。"""
    script["shots"] = [{"text": "读can't", "durationSeconds": 1}]
    keywords.return_value.choices[0].message.content = json.dumps({"keywords": {"1": "can't"}})
    response = client.post(URL, json=script)
    assert response.status_code == 200, response.text
    cue, = response.json()["cues"]
    assert (cue["text"], cue["keywords"]) == ("读can't", ["can't"])


@pytest.mark.parametrize("first", ["甲", "甲乙丙丁"])
def test_exactly_one_frame_per_cue(client, script, keywords, first):
    """三帧足够三条字幕，等分或首段较长均须给末条留帧，静音镜不占字幕。"""
    script["shots"] = [{"durationSeconds": 0.1}, {"text": f"{first}，戊，己", "durationSeconds": 0.1}]
    response = client.post(URL, json=script)
    assert response.status_code == 200, response.text
    cues = response.json()["cues"]
    assert [(c["startSeconds"], c["endSeconds"]) for c in cues] == [(i / 30, (i + 1) / 30) for i in range(3, 6)]
    assert [c["text"] for c in cues] == [first, "戊", "己"]
    keywords.assert_called_once()


def test_too_many_cues_for_available_frames(client, script, keywords):
    """四条字幕无法落入三帧，提词服务不可用也应直接返回输入错误。"""
    keywords.side_effect = TimeoutError()
    script["shots"] = [{"text": "甲，乙，丙，丁", "durationSeconds": 0.1}]
    response = client.post(URL, json=script)
    assert response.status_code == 422 and "不足一帧" in response.json()["detail"]
    keywords.assert_not_called()


def test_fractional_last_frame_is_not_exported(client, template_payload, keywords, mocker):
    """24 fps 旧模板在 0.1 秒时仅导出两帧，最后不足半帧的时间不能承载第三条字幕。"""
    seed_sprite(canvas=(1080, 1920, 24))
    template_payload["tracks"].append(remotion_track(text_target="subtitle", start=0))
    template = save_template(TemplateSave.model_validate(template_payload))
    mocker.patch.object(subtitle_capacity, "remotion_capacities", return_value=[8])
    response = client.post(URL, json={"styleId": str(template.template_id), "shots": [
        {"text": "甲，乙，丙", "durationSeconds": 0.1},
    ]})
    assert response.status_code == 422 and "第 1 镜" in response.json()["detail"]
    keywords.assert_not_called()


def test_layout_revision_tracks_sprite_overwrites(client, template_payload, keywords, published, mocker):
    """同一模板按相同参数可复用；覆盖发布同 ID 字效即使未改模板也须使旧排版失效。"""
    asset = published_sprite(client, published.version.id)
    template_payload["tracks"].append(remotion_track(text_target="subtitle", start=0, sprite_id=asset.sprite_id))
    template = save_template(TemplateSave.model_validate(template_payload))
    payload = {"styleId": str(template.template_id), "shots": [{"text": "脆皮鸡翅搭配饮料", "durationSeconds": 2}]}
    keywords.return_value.choices[0].message.content = json.dumps({"keywords": {}})

    def prepare():
        """以相同输入重新预处理，检查接口成功后比较排版版本和切片。"""
        response = client.post(URL, json=payload)
        assert response.status_code == 200, response.text
        return response.json()

    # 固定测量结果，验证即使容量不变也能识别同 ID 的新发布版本。
    measure = mocker.patch.object(subtitle_capacity, "remotion_capacities", return_value=[10])
    before = prepare()
    assert prepare()["layoutRevision"] == before["layoutRevision"]
    newer = another_version(published, defaults={"fontSize": 66})
    published_sprite(client, newer.id, target_sprite_id=asset.sprite_id)
    after = prepare()
    assert before["templateRevision"] == after["templateRevision"]
    assert before["layoutRevision"] != after["layoutRevision"]
    measure.return_value = [6]
    narrower = prepare()
    assert narrower["layoutRevision"] != after["layoutRevision"]
    assert [len(result["cues"]) for result in (after, narrower)] == [1, 2]


def test_ims_template_and_english_cues(client, template_payload, keywords, monkeypatch):
    """纯 IMS 模板按输出画布测量，不读 IMS 凭据；英文按词界切分，字幕不串镜。"""
    monkeypatch.setenv("COMPOSITION_WIDTH", "720")
    template_payload["tracks"][1]["editor"]["subtitleSize"] = 90
    template = save_template(TemplateSave.model_validate(template_payload))
    keywords.return_value.choices[0].message.content = json.dumps({"keywords": {"1": "Fresh"}})
    response = client.post(URL, json={"styleId": str(template.template_id), "shots": [
        {"text": "Fresh eggs", "durationSeconds": 1}, {"text": "daily", "durationSeconds": 1.5},
    ]})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["maxSegmentChars"] == 6
    assert [cue["text"] for cue in body["cues"]] == ["Fresh", "eggs", "daily"]
    assert body["cues"][0]["keywords"] == ["Fresh"]
    assert body["cues"][2]["startSeconds"] == 1 and body["cues"][2]["endSeconds"] == 2.5
