"""Published Sprite search lifecycle and fail-closed matching; run with pytest tests/test_remotion_sprite_search.py."""

import hashlib
import json
from contextlib import nullcontext

import pytest

from pydantic import SecretStr

from server.remotion_templates import sprite_search


@pytest.fixture(autouse=True)
def isolated_index_catalog(monkeypatch):
    """Reuse each test's in-memory catalog for paged reads and current-row checks; never access MySQL."""
    monkeypatch.setattr(sprite_search.sprite_store, "index_lock", lambda: nullcontext(True))
    monkeypatch.setattr(sprite_search.sprite_store, "pages", lambda: iter([sprite_search.sprite_store.listing()]))
    monkeypatch.setattr(sprite_search.sprite_store, "get", lambda key: dict(sprite_search.sprite_store.listing()).get(key))


class FakeCollection:
    """Keep Chroma records in memory while exercising the real indexing and matching rules."""

    def __init__(self):
        """Start with an empty published catalog."""
        self.rows = {}
        self.distance = 0.04
        self.distances = {}
        self.query_limit = None

    def get(self, **kwargs):
        """Return IDs and metadata in Chroma's collection shape."""
        ids = [key for key in self.rows if key in kwargs.get("ids", self.rows)]
        offset = kwargs.get("offset", 0)
        ids = ids[offset:offset + kwargs.get("limit", len(ids))]
        return {"ids": ids, "metadatas": [self.rows[key][1] for key in ids]}

    def upsert(self, *, ids, documents, embeddings, metadatas):
        """Replace one indexed publication by its stable ID."""
        self.rows[ids[0]] = (documents[0], metadatas[0], embeddings[0])

    def delete(self, *, ids):
        """Remove publications that MySQL no longer contains."""
        for identifier in ids:
            self.rows.pop(identifier, None)

    def query(self, **kwargs):
        """Return stored candidates and keep the requested recall size visible to tests."""
        self.query_limit = kwargs["n_results"]
        kind = (kwargs.get("where") or {}).get("kind")
        ids = [key for key, row in self.rows.items() if kind is None or row[1].get("kind") == kind][:self.query_limit]
        return {"ids": [ids], "metadatas": [[self.rows[key][1] for key in ids]],
                "documents": [[self.rows[key][0] for key in ids]],
                "distances": [[self.distances.get(key, self.distance) for key in ids]]}


def test_index_uses_code_description_name_kind_and_updates_and_deletes(monkeypatch, tmp_path):
    """新增、覆盖、改名、删除只留下 MySQL 当前资产的向量和文字。"""
    code = "return <b>标题</b>"
    data = {"sprite-1": {"name": "霓虹标题", "kind": "SPRITE_KIND_TEXT", "tsx_code": code,
                         "code_sha256": hashlib.sha256(code.encode()).hexdigest(), "parameters": []}}
    collection = FakeCollection()
    (tmp_path / "modules.json").write_text("[]", encoding="utf-8")
    (tmp_path / "pytorch_model.bin").touch()
    settings = sprite_search.SpriteSearchSettings(_env_file=None, embedding_model_path=str(tmp_path),
        description_api_key=SecretStr("key"), description_model="model", description_base_url="http://model/v1")
    search = sprite_search.SpriteSearch(settings)
    assert search.index_enabled and search.enabled
    monkeypatch.setattr(search, "_collection", lambda: collection)
    monkeypatch.setattr(search, "_chat", lambda *_: "蓝紫色发光标题，文字从下方上移并淡入，关键词持续呼吸发光。")
    monkeypatch.setattr(search, "_embed", lambda _: [1.0, 0.0])
    monkeypatch.setattr(sprite_search.sprite_store, "listing", lambda: list(data.items()))
    search.reconcile()
    assert "霓虹标题" in collection.rows["sprite-1"][0]
    assert "SPRITE_KIND_TEXT" in collection.rows["sprite-1"][0]
    assert "上移并淡入" in collection.rows["sprite-1"][0]
    old = collection.rows["sprite-1"][1]["revision"]
    data["sprite-1"]["name"] = "蓝紫光标题"
    search.reconcile()
    assert collection.rows["sprite-1"][1]["revision"] != old
    old = collection.rows["sprite-1"][1]["revision"]
    prompts = []

    def describe_defaults(_system, prompt):
        """Record the actual description request after an unbound nested default changes."""
        prompts.append(json.loads(prompt))
        return "蓝紫色发光标题，内部装饰改为红色并随标题一同淡入。"

    monkeypatch.setattr(search, "_chat", describe_defaults)
    data["sprite-1"]["default_config_json"] = '{"decoration":{"color":"#FF0000"}}'
    search.reconcile()
    assert collection.rows["sprite-1"][1]["revision"] != old
    assert prompts[0]["default_config_json"] == data["sprite-1"]["default_config_json"]
    data.clear()
    search.reconcile()
    assert collection.rows == {}


def test_search_settings_use_isolated_environment(tmp_path):
    """搜索配置和其他服务配置共用测试临时 env，不读取开发机真实配置。"""
    from server.remotion_templates.settings import SpriteSearchSettings
    assert SpriteSearchSettings.model_config["env_file"] == tmp_path / "server/.env"
    assert SpriteSearchSettings().embedding_model_path == ""


def test_reconcile_does_not_overwrite_a_newer_publication(monkeypatch):
    """描述生成期间资产变更时，旧快照不能覆盖索引中的新版。"""
    old = {"name": "old", "tsx_code": "code", "code_sha256": hashlib.sha256(b"code").hexdigest()}
    current = dict(old)
    collection = FakeCollection()
    search = sprite_search.SpriteSearch(sprite_search.SpriteSearchSettings(_env_file=None))
    monkeypatch.setattr(type(search), "index_enabled", property(lambda _: True))
    monkeypatch.setattr(search, "_collection", lambda: collection)
    monkeypatch.setattr(sprite_search.sprite_store, "pages", lambda: iter([[('asset', old)]]))
    monkeypatch.setattr(sprite_search.sprite_store, "get", lambda _: current)

    def describe(_data):
        """Publish a new revision while the old description request is in flight."""
        current["name"] = "new"
        collection.rows["asset"] = ("new", {"revision": search._revision(current)}, [1.0])
        return "old description"

    monkeypatch.setattr(search, "_describe", describe)
    monkeypatch.setattr(search, "_embed", lambda _: [1.0])
    assert search.reconcile() is False
    assert collection.rows["asset"][0] == "new"


def test_reconcile_pages_vectors_and_keeps_new_publications(monkeypatch):
    """分批清理多余向量，MySQL 中新出现的资产即使不在旧遍历结果也不能被删。"""
    collection = FakeCollection()
    collection.rows = {f"asset-{i}": ("text", {}, [1.0]) for i in range(250)}
    search = sprite_search.SpriteSearch(sprite_search.SpriteSearchSettings(_env_file=None))
    monkeypatch.setattr(type(search), "index_enabled", property(lambda _: True))
    monkeypatch.setattr(search, "_collection", lambda: collection)
    monkeypatch.setattr(sprite_search.sprite_store, "pages", lambda: iter([]))
    monkeypatch.setattr(sprite_search.sprite_store, "get", lambda key: {} if key == "asset-249" else None)
    original_get = collection.get
    sizes = []

    def bounded_get(**kwargs):
        """Assert each vector inventory read has an explicit upper bound."""
        sizes.append(kwargs["limit"])
        return original_get(**kwargs)

    monkeypatch.setattr(collection, "get", bounded_get)
    assert search.reconcile()
    assert list(collection.rows) == ["asset-249"]
    assert len(sizes) >= 3 and max(sizes) == 100


def test_busy_index_writer_is_retried_without_writing(monkeypatch):
    """后台与手动索引争用写锁时，本轮返回待重试，不并发覆盖向量。"""
    search = sprite_search.SpriteSearch(sprite_search.SpriteSearchSettings(_env_file=None))
    monkeypatch.setattr(type(search), "index_enabled", property(lambda _: True))
    monkeypatch.setattr(sprite_search.sprite_store, "index_lock", lambda: nullcontext(False))
    monkeypatch.setattr(search, "_collection", lambda: pytest.fail("must not write while another pass owns the lock"))
    assert search.reconcile() is False


def test_partial_index_failure_is_reported_and_retried(monkeypatch, tmp_path):
    """单条描述失败不阻断整轮，下一次对账重试缺失资产。"""
    code = "return <b>标题</b>"
    data = {"sprite-1": {"name": "霓虹标题", "kind": "SPRITE_KIND_TEXT", "tsx_code": code,
                         "code_sha256": hashlib.sha256(code.encode()).hexdigest()}}
    (tmp_path / "modules.json").write_text("[]", encoding="utf-8")
    (tmp_path / "pytorch_model.bin").touch()
    settings = sprite_search.SpriteSearchSettings(_env_file=None, embedding_model_path=str(tmp_path),
        description_api_key=SecretStr("key"), description_model="model", description_base_url="http://model/v1")
    search = sprite_search.SpriteSearch(settings)
    collection = FakeCollection()
    monkeypatch.setattr(search, "_collection", lambda: collection)
    monkeypatch.setattr(search, "_embed", lambda _: [1.0, 0.0])
    monkeypatch.setattr(sprite_search.sprite_store, "listing", lambda: list(data.items()))
    attempts = 0

    def describe(*_):
        """Fail the first model call and succeed on retry."""
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise RuntimeError("model temporarily unavailable")
        return "蓝紫色发光标题，文字从下方上移并淡入，关键词持续呼吸发光。"

    monkeypatch.setattr(search, "_describe", describe)
    assert search.reconcile() is False
    assert collection.rows == {}
    assert search.reconcile() is True
    assert "sprite-1" in collection.rows


def test_clear_and_rebuild_commands_only_touch_the_sprite_collection(monkeypatch, tmp_path, capsys):
    """手动清空后从既有 MySQL 资产回填，命令不连接真实服务。"""
    code = "return <b>标题</b>"
    data = {"sprite-1": {"name": "霓虹标题", "kind": "SPRITE_KIND_TEXT", "tsx_code": code,
                         "code_sha256": hashlib.sha256(code.encode()).hexdigest()}}
    collection = FakeCollection()
    (tmp_path / "modules.json").write_text("[]", encoding="utf-8")
    (tmp_path / "pytorch_model.bin").touch()
    settings = sprite_search.SpriteSearchSettings(_env_file=None, embedding_model_path=str(tmp_path),
        description_api_key=SecretStr("key"), description_model="model", description_base_url="http://model/v1")
    search = sprite_search.SpriteSearch(settings)
    monkeypatch.setattr(sprite_search, "SpriteSearch", lambda: search)
    monkeypatch.setattr(search, "_collection", lambda **_kwargs: collection)
    monkeypatch.setattr(search, "_chat", lambda *_: "蓝紫色发光标题，文字从下方上移并淡入，关键词持续呼吸发光。")
    monkeypatch.setattr(search, "_embed", lambda _: [1.0, 0.0])
    monkeypatch.setattr(sprite_search.sprite_store, "listing", lambda: list(data.items()))

    assert sprite_search.main(["rebuild"]) == 0
    assert list(collection.rows) == ["sprite-1"]
    assert sprite_search.main(["status"]) == 0
    assert sprite_search.main(["clear"]) == 0
    assert collection.rows == {}
    assert sprite_search.main(["status"]) == 1
    assert sprite_search.main(["rebuild"]) == 0
    assert list(collection.rows) == ["sprite-1"]
    output = capsys.readouterr().out
    assert "Cleared 1 Sprite vectors" in output
    assert "Missing: 1 (sprite-1)" in output
    assert "In sync" in output


def test_status_detects_drift_even_when_mysql_and_chroma_counts_match(monkeypatch, capsys):
    """数量相等时仍能辨别缺失、过期和多余的向量，且检查不写入。"""
    code = "return <b>标题</b>"
    data = {sprite_id: {"name": sprite_id, "kind": "SPRITE_KIND_TEXT", "tsx_code": code,
                        "code_sha256": hashlib.sha256(code.encode()).hexdigest()}
            for sprite_id in ("sprite-1", "sprite-2")}
    collection = FakeCollection()
    collection.rows = {"sprite-2": ("old", {"revision": "old", "embedding_model": "BAAI/bge-m3"}, [1.0]),
                       "sprite-extra": ("extra", {"revision": "extra"}, [1.0])}
    search = sprite_search.SpriteSearch(sprite_search.SpriteSearchSettings(_env_file=None))
    monkeypatch.setattr(sprite_search, "SpriteSearch", lambda: search)
    monkeypatch.setattr(search, "_collection", lambda **_kwargs: collection)
    monkeypatch.setattr(sprite_search.sprite_store, "listing", lambda: list(data.items()))

    assert sprite_search.main(["status"]) == 1
    output = capsys.readouterr().out
    assert "MySQL: 2, Chroma: 2" in output
    assert "Missing: 1 (sprite-1)" in output
    assert "Outdated: 1 (sprite-2)" in output
    assert "Extra: 1 (sprite-extra)" in output
    assert "Out of sync" in output
    assert len(collection.rows) == 2


def test_search_returns_current_candidates_above_threshold_and_near_best(monkeypatch, tmp_path):
    """只保留前十条中分数至少 0.7、距有效第一名不超过 0.1 的当前资产。"""
    data = {f"sprite-{i}": {"name": f"标题 {i}", "kind": "SPRITE_KIND_TEXT", "tsx_code": "code",
            "code_sha256": hashlib.sha256(b"code").hexdigest()} for i in range(11)}
    collection = FakeCollection()
    (tmp_path / "modules.json").write_text("[]", encoding="utf-8")
    (tmp_path / "pytorch_model.bin").touch()
    settings = sprite_search.SpriteSearchSettings(_env_file=None, embedding_model_path=str(tmp_path),
        description_api_key=SecretStr("key"), description_model="model", description_base_url="http://model/v1")
    search = sprite_search.SpriteSearch(settings)
    monkeypatch.setattr(search, "_collection", lambda: collection)
    monkeypatch.setattr(search, "_embed", lambda _: [1.0, 0.0])
    monkeypatch.setattr(sprite_search.sprite_store, "get", lambda key: data.get(key))
    for key, item in data.items():
        collection.upsert(ids=[key], documents=[item["name"]], embeddings=[[1.0, 0.0]],
                          metadatas=[{"revision": search._revision(item), "kind": item["kind"],
                                      "embedding_model": settings.embedding_model,
                                      "description": f"{item['name']}发光上移"}])
    data["sprite-9"]["name"] = "已改名"
    collection.distances = {"sprite-0": 0.1, "sprite-1": 0.19, "sprite-2": 0.2,
                            "sprite-3": 0.21, "sprite-4": 0.3, "sprite-9": 0.05}
    collection.distance = 0.8
    monkeypatch.setattr(search, "_api", lambda *_: (_ for _ in ()).throw(AssertionError("no rerank API call")))
    matches = search.search("发光上移标题")
    assert collection.query_limit == 10
    assert [item.sprite_id for item in matches] == ["sprite-0", "sprite-1", "sprite-2"]
    assert [round(item.score, 2) for item in matches] == [0.9, 0.81, 0.8]
    assert [item.distance for item in matches] == [0.1, 0.19, 0.2]
    collection.distances = {"sprite-0": 0.3, "sprite-1": 0.31}
    assert [item.sprite_id for item in search.search("发光上移标题")] == ["sprite-0"]


def test_search_rechecks_kind_against_current_publication(monkeypatch):
    """检索带类型过滤，且不信任向量服务返回的跨类型资产。"""
    search = sprite_search.SpriteSearch(sprite_search.SpriteSearchSettings(_env_file=None))
    collection = FakeCollection()
    catalog = {}
    for key, kind in [("text", "SPRITE_KIND_TEXT"), ("transition", "SPRITE_KIND_TRANSITION_OVERLAY")]:
        data = {"name": key, "kind": kind, "tsx_code": "code",
                "code_sha256": hashlib.sha256(b"code").hexdigest()}
        catalog[key] = data
        collection.rows[key] = (key, {"revision": search._revision(data), "kind": kind,
                                      "embedding_model": search.settings.embedding_model}, [1.0])
    original_query = collection.query

    def unfiltered_query(**kwargs):
        """Simulate a vector service returning a wrong-kind record despite the requested filter."""
        assert kwargs.pop("where") == {"kind": "SPRITE_KIND_TEXT"}
        return original_query(**kwargs)

    monkeypatch.setattr(collection, "query", unfiltered_query)
    monkeypatch.setattr(type(search), "enabled", property(lambda _: True))
    monkeypatch.setattr(search, "_collection", lambda: collection)
    monkeypatch.setattr(search, "_embed", lambda _: [1.0])
    monkeypatch.setattr(sprite_search.sprite_store, "get", catalog.get)
    assert [item.sprite_id for item in search.search("效果", "SPRITE_KIND_TEXT")] == ["text"]


def test_search_rejects_invalid_vector_distance_and_empty_catalog(monkeypatch, tmp_path):
    """空索引无候选，非法余弦距离不能流入 Outer。"""
    import pytest

    collection = FakeCollection()
    (tmp_path / "modules.json").write_text("[]", encoding="utf-8")
    (tmp_path / "pytorch_model.bin").touch()
    settings = sprite_search.SpriteSearchSettings(_env_file=None, embedding_model_path=str(tmp_path),
        description_api_key=SecretStr("key"), description_model="model", description_base_url="http://model/v1")
    search = sprite_search.SpriteSearch(settings)
    monkeypatch.setattr(search, "_collection", lambda: collection)
    monkeypatch.setattr(search, "_embed", lambda _: [1.0, 0.0])
    assert search.search("标题") == []
    data = {"name": "标题", "kind": "SPRITE_KIND_TEXT", "tsx_code": "code",
            "code_sha256": hashlib.sha256(b"code").hexdigest()}
    monkeypatch.setattr(sprite_search.sprite_store, "get", lambda _: data)
    collection.upsert(ids=["sprite-1"], documents=["标题"], embeddings=[[1.0, 0.0]],
                      metadatas=[{"revision": search._revision(data), "embedding_model": settings.embedding_model,
                                  "description": "白色标题"}])
    collection.distances["sprite-1"] = float("nan")
    with pytest.raises(ValueError, match="invalid cosine distance"):
        search.search("标题")


def test_local_embedding_uses_the_model_path_and_1024_normalized_values(monkeypatch):
    """索引和查询使用同一个本地模型，拒绝错误维度且不调用向量 API。"""
    import pytest

    calls = []

    class FakeModel:
        """Return a known vector without loading model weights or contacting a service."""

        def encode(self, text):
            """Record the input and return a non-unit 1024-dimensional vector."""
            calls.append(text)
            return [2.0] + [0.0] * 1023

    paths = []
    monkeypatch.setattr(sprite_search, "_embedding_model", lambda path: paths.append(path) or FakeModel())
    settings = sprite_search.SpriteSearchSettings(_env_file=None, embedding_model_path="/models/bge-m3")
    search = sprite_search.SpriteSearch(settings)
    monkeypatch.setattr(search, "_api", lambda *_: (_ for _ in ()).throw(AssertionError("embedding API called")))
    assert search._embed("资产描述") == [1.0] + [0.0] * 1023
    assert search._embed("用户问题") == [1.0] + [0.0] * 1023
    assert paths == ["/models/bge-m3"] * 2 and calls == ["资产描述", "用户问题"]
    monkeypatch.setattr(FakeModel, "encode", lambda *_: [1.0])
    with pytest.raises(ValueError, match="1024 dimensions"):
        search._embed("错误维度")


def test_search_stays_disabled_until_model_files_exist(tmp_path):
    """模型尚未下载完成时不向 Outer 提供检索工具。"""
    settings = sprite_search.SpriteSearchSettings(_env_file=None, embedding_model_path=str(tmp_path),
        description_api_key=SecretStr("key"), description_model="model", description_base_url="http://model/v1")
    search = sprite_search.SpriteSearch(settings)
    assert not search.enabled
    (tmp_path / "modules.json").write_text("[]", encoding="utf-8")
    assert not search.enabled
    (tmp_path / "pytorch_model.bin").touch()
    assert search.enabled
