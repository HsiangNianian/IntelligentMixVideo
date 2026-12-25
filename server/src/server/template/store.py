# MySQL 模板存储：列表保留每条记录的校验结果，详情只返回有效模板，事务保护写入。

import json
from datetime import UTC, datetime
from threading import Lock
from uuid import UUID, uuid4, uuid5

from fastapi import HTTPException
from pydantic import ValidationError
from google.protobuf.json_format import ParseError
from sqlalchemy import JSON, Column, MetaData, String, Table, delete, inspect, select
from sqlalchemy.dialects.mysql import DATETIME
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from generated.imv.sprite.v1 import sprite_pb2 as sprite_pb

from ..database import get_engine
from ..remotion_templates import placement, sprite_store, sprites
from ..remotion_templates.categories import BILINGUAL_PROP, bilingual as is_bilingual
from ..remotion_templates.store import Conflict
from . import covers, images
from .schema import EffectTrack, Template, TemplateCover, TemplateSave, TemplateSummary, completeness_error, effect_catalog
from .split_screen import SplitScreen

# 旧服务端严格校验配置 JSON，图片显示方式单独按栏和图片引用保存。
metadata = MetaData()
templates = Table(
    "templates", metadata,
    Column("template_id", String(36), primary_key=True),
    Column("name", String(100, collation="utf8mb4_bin"), nullable=False, unique=True),
    Column("configuration", JSON, nullable=False),
    Column("frame_mask_fits", JSON(none_as_null=True)),
    Column("cover", JSON(none_as_null=True)),
    Column("created_at", DATETIME(fsp=6), nullable=False),
    Column("updated_at", DATETIME(fsp=6), nullable=False, index=True),
    mysql_charset="utf8mb4",
)
_schema_lock = Lock()
_ready_engine = None
# 占用 VFX 名额的 Sprite 分类；未指定类型的历史资产按视频特效处理，与资产库分类一致。
VFX_KINDS = {sprite_pb.SPRITE_KIND_VIDEO_OVERLAY, sprite_pb.SPRITE_KIND_UNSPECIFIED}


def initialize_schema():
    """首次请求创建模板表或升级旧库；已试用独立封面表的库保留原版本和地址。"""
    global _ready_engine
    engine = get_engine()
    with _schema_lock:
        if _ready_engine is not engine:
            with engine.begin() as connection:
                metadata.create_all(connection)
                schema = inspect(connection)
                columns = {field["name"] for field in schema.get_columns("templates")}
                if "cover" not in columns:
                    connection.exec_driver_sql("ALTER TABLE templates ADD COLUMN cover JSON NULL")
                if "frame_mask_fits" not in columns:
                    connection.exec_driver_sql("ALTER TABLE templates ADD COLUMN frame_mask_fits JSON NULL")
                if schema.has_table("template_covers"):
                    connection.exec_driver_sql("""
                        UPDATE templates SET cover = (
                            SELECT JSON_OBJECT('revision', c.revision, 'source', c.source,
                                               'published_revision', c.published_revision, 'url', c.url)
                            FROM template_covers c WHERE c.template_id = templates.template_id
                        ) WHERE cover IS NULL AND EXISTS (
                            SELECT 1 FROM template_covers c WHERE c.template_id = templates.template_id
                        )
                    """)
            _ready_engine = engine
    return engine


def _configuration(row) -> dict:
    """恢复图片显示方式，旧服务端更换过图片时忽略不再匹配的设置。"""
    if not isinstance(row.configuration, dict):
        raise ValueError("模板配置必须为对象")
    if {"template_id", "name", "created_at", "updated_at"} & row.configuration.keys():
        raise ValueError("模板配置不能包含存储元数据")
    mask = row.configuration.get("frame_mask")
    if not row.frame_mask_fits or not isinstance(mask, dict):
        return row.configuration
    if not isinstance(row.frame_mask_fits, dict):
        raise ValueError("蒙版图片显示方式必须为对象")
    mask = mask.copy()
    for edge in ("top", "bottom"):
        bar = mask.get(edge)
        saved = row.frame_mask_fits.get(edge)
        if saved is None:
            continue
        if not isinstance(saved, dict) or not saved.get("imageId") or "imageFit" not in saved:
            raise ValueError("蒙版图片显示方式缺少图片引用或模式")
        if isinstance(bar, dict) and bar.get("imageId") == saved["imageId"]:
            mask[edge] = {**bar, "imageFit": saved["imageFit"]}
    return {**row.configuration, "frame_mask": mask}


def to_template(row) -> Template:
    """将 MySQL 的无时区 UTC 字段恢复为带时区的 API 响应。"""
    template = Template(
        **_configuration(row), template_id=row.template_id, name=row.name,
        created_at=row.created_at.replace(tzinfo=UTC),
        updated_at=row.updated_at.replace(tzinfo=UTC),
    )
    if row.cover:
        template.cover = TemplateCover.model_validate(row.cover)
    issue = completeness_error(template)
    if issue:
        raise ValueError(issue)
    return template


def validation_message(error: ValueError) -> str:
    """业务错误只返回字段位置和原因，不回显整条模板内容。"""
    if isinstance(error, ValidationError):
        return "；".join(f"{'.'.join(map(str, item['loc'])) or 'template'}：{item['msg']}"
                        for item in error.errors(include_input=False, include_url=False))
    return str(error)


def summarize(row) -> TemplateSummary:
    """单条业务校验失败保留摘要；数据库及元数据损坏继续直接报错。"""
    summary = TemplateSummary(
        template_id=row.template_id, name=row.name,
        created_at=row.created_at.replace(tzinfo=UTC), updated_at=row.updated_at.replace(tzinfo=UTC),
    )
    try:
        template = to_template(row)
    except ValueError as error:
        summary.validation_error = validation_message(error)
        return summary
    summary.cover = template.cover
    summary.description = template.description
    summary.track_count = len(template.tracks)
    summary.title = next(track.editor.title for track in template.tracks if track.target == "title" and track.language == "zh")
    summary.subtitle = next(track.editor.subtitle for track in template.tracks if track.target == "subtitle" and track.language == "zh")
    return summary


def list_templates() -> list[TemplateSummary]:
    """按最近更新优先返回模板；同一时间使用 ID 稳定排序。"""
    with initialize_schema().connect() as connection:
        rows = connection.execute(select(templates).order_by(
            templates.c.updated_at.desc(), templates.c.template_id,
        ))
        return [summarize(row) for row in rows]


def get_template(template_id: UUID) -> Template:
    """查找单个模板；不存在返回 404。"""
    with initialize_schema().connect() as connection:
        row = connection.execute(select(templates).where(
            templates.c.template_id == str(template_id),
        )).first()
        if row is None:
            raise HTTPException(404, "模板不存在")
        try:
            return to_template(row)
        except ValueError as error:
            raise HTTPException(409, f"模板 {template_id} 不符合当前规则：{validation_message(error)}") from error


def check_slot(track: EffectTrack, kind: int) -> None:
    """核对 Sprite 分类：字效绑定标题、字幕或自带固定文字，转场占用视频交界处，其他分类两者都不设置（422）。

    旧 business_target 用途仍可独立叠加，不补写会替代 IMS 文字的 text_target；标题/字幕用途同样只属于字效，
    否则保存成功的模板会在每次合成渲染时失败（422）。
    作用于文字的字效由该文字对象提供文字与关键词（合成时由总线填入），所以不能再覆盖这两个参数（422）。
    """
    editor = track.editor.remotion
    legacy_target = editor.business_target if editor else None
    if editor and editor.fixed_text is not None:
        # 固定文案的分类和正文由 placement.resolve 与独立叠加接口共同校验。
        return
    if kind == sprite_pb.SPRITE_KIND_TEXT:
        if track.text_target is None and legacy_target not in {"title", "subtitle"}:
            raise HTTPException(422, f"Remotion 字效「{track.id}」须作用于标题或底部字幕，或填写气泡字固定文字")
        overrides = {item.key for item in editor.parameters} if editor else set()
        if bound := sorted(overrides & {sprites.TEXT_PROP, sprites.KEYWORDS_PROP, BILINGUAL_PROP}):
            raise HTTPException(422, f"Remotion 字效「{track.id}」不能覆盖 {'、'.join(bound)}")
    elif track.text_target is not None or legacy_target in {"title", "subtitle"}:
        raise HTTPException(422, f"Remotion 片段「{track.id}」不是字效，不能作用于文字")
    if kind == sprite_pb.SPRITE_KIND_TRANSITION_OVERLAY:
        if track.transition_boundary is None:
            raise HTTPException(422, f"Remotion 转场「{track.id}」须指定视频交界处")
    elif track.transition_boundary is not None:
        raise HTTPException(422, f"Remotion 片段「{track.id}」不是转场，不能占用视频交界处")


def check_bilingual(track: EffectTrack, published: sprite_pb.PublishedSprite, tracks: list[EffectTrack]) -> None:
    """双语字效（双语字幕）自己同时显示中英两种语言：它必须作用于中文对象、该对象的英文文字已开启，且不能另有英文字效。

    合成时按切片把同一句的英文译文注入字效的下栏，所以缺少英文文字就取不到译文，英文字效又会把英文再显示一遍（422）。
    """
    if not is_bilingual(json.loads(published.config_schema_json or "{}")):
        return
    if track.text_target is None or track.language == "en":
        raise HTTPException(422, f"Remotion 字效「{track.id}」是双语字效，已同时显示中英两种语言，须作用于中文标题或中文字幕")
    role = "标题" if track.text_target == "title" else "字幕"
    english = next((item for item in tracks if item.target == track.text_target and item.language == "en"), None)
    if english is None or not english.enabled:
        raise HTTPException(422, f"Remotion 字效「{track.id}」是双语字效，需要同时开启中英双语：合成时用英文{role}的译文显示下栏")
    if any(item.target == "remotion" and item.text_target == track.text_target and item.language == "en" for item in tracks):
        raise HTTPException(422, f"Remotion 字效「{track.id}」是双语字效，已显示英文{role}，请移除额外的英文{role}字效")


def save_template(data: TemplateSave, cover_source: str | None = None) -> Template:
    """原子创建或完整覆盖；锁定待更新行，并以数据库唯一约束处理并发重名。

    Remotion 片段引用的 Sprite 必须已发布，且画布尺寸与帧率一致（422）：叠加渲染要把它们叠成同一个视频，
    不一致的模板到总线渲染时才会失败，所以在保存时拒绝。每个片段的参数覆盖与宿主变换也按所引用 Sprite 的
    发布参数契约检查（422）。字效绑定标题、字幕或独立显示固定文字，转场占用视频交界处，
    Remotion 视频特效与 IMS VFX 合计最多一个（422）。被模板引用的 Sprite 不能删除（`templates_using`），
    只有与删除同时发生的保存才可能留下失效引用，届时总线渲染以 sprite_missing 报告。
    """
    # 创建和更新都检查必需文字对象，检查通过后才访问资产及模板数据库。
    if issue := completeness_error(data):
        raise HTTPException(422, issue)
    if data.frame_mask:
        for image_id in {bar.image_id for bar in (data.frame_mask.top, data.frame_mask.bottom) if bar.image_id}:
            images.read_image(image_id)
    clips = [track for track in data.tracks if track.target == "remotion"]
    clip_ids = {str(track.sprite_id) for track in clips}
    if clip_ids:
        found = sprite_store.records(clip_ids)
        if unknown := clip_ids - found.keys():
            raise HTTPException(422, f"Remotion 资产尚未发布：{'、'.join(sorted(unknown))}")
        published = {}
        for sprite_id, record in found.items():
            try:
                published[sprite_id] = sprites.published_from(record)
            except (Conflict, ValueError, ParseError, TypeError):
                raise HTTPException(422, f"Remotion 资产记录已损坏：{sprite_id}") from None
        canvases = {(item.canvas.width, item.canvas.height, item.canvas.fps) for item in published.values()}
        if len(canvases) > 1:
            sizes = "、".join(sorted(f"{width}x{height}@{fps}" for width, height, fps in canvases))
            raise HTTPException(422, f"Remotion 资产的画布尺寸或帧率不一致，无法叠成同一个视频：{sizes}")
        for track in clips:
            sprite = published[str(track.sprite_id)]
            try:
                placement.resolve(sprite, track.editor.remotion)
            except ValueError as exc:
                raise HTTPException(422, f"Remotion 片段「{track.id}」：{exc}") from None
            check_slot(track, sprite.kind)
            if not track.editor.remotion or track.editor.remotion.fixed_text is None:
                check_bilingual(track, sprite, data.tracks)
        effects = sum(published[str(track.sprite_id)].kind in VFX_KINDS for track in clips)
        if effects + sum(track.target == "vfx" for track in data.tracks) > 1:
            raise HTTPException(422, "VFX 最多一个，Remotion 视频特效也占用这个名额")
    template_id = str(data.template_id or uuid4())
    catalog = effect_catalog()
    configuration = data.model_dump(mode="json", by_alias=True, exclude={"template_id", "name"})
    configuration["effects"] = [catalog[key].model_dump(mode="json") for key in data.effect_ids]
    try:
        with initialize_schema().begin() as connection:
            now = datetime.now(UTC).replace(tzinfo=None)
            values = {"name": data.name, "configuration": configuration, "updated_at": now}
            existing = None
            if data.template_id:
                existing = connection.execute(select(templates).where(
                    templates.c.template_id == template_id,
                ).with_for_update()).first()
                if existing is None:
                    raise HTTPException(404, "模板不存在")
                previous_config = _configuration(existing)
                # 旧客户端省略新配置时保留；开关的显式 false 仍正常保存。
                for field in ("frame_mask", "split_screen", "avatar_effects", "avatar_preview"):
                    if field not in data.model_fields_set and field in previous_config:
                        configuration[field] = previous_config[field]
                if data.split_screen is not None:
                    previous = previous_config.get("split_screen", {})
                    if "layout" not in data.split_screen.model_fields_set:
                        configuration["split_screen"]["layout"] = previous.get("layout", "split")
                    # 旧版仍会提交窗口位置，但不认识圆形头像时段及描边。
                    if "circle_avatar" not in data.split_screen.model_fields_set and "circleAvatar" in previous:
                        configuration["split_screen"]["circleAvatar"] = previous["circleAvatar"]
                    # 新窗口与继承的布局或描边必须一起校验，避免写入后读取模板才发现半径不足。
                    try:
                        SplitScreen.model_validate(configuration["split_screen"])
                    except ValidationError as exc:
                        raise HTTPException(422, f"同屏布局无效：{validation_message(exc)}") from exc
                # 旧客户端会重发留量和时长，但不知道圆形蒙版的起点。显式传 0 才移回片头。
                if data.avatar_effects is not None and "opening_start" not in data.avatar_effects.model_fields_set:
                    configuration["avatar_effects"]["openingStart"] = previous_config.get("avatar_effects", {}).get("openingStart", 0)
                # 纯色版客户端仍会发送上下栏，但不认识 gradient；仅显式开关覆盖已有渐变。
                if data.frame_mask is not None:
                    for edge in ("top", "bottom"):
                        old_bar = previous_config.get("frame_mask", {}).get(edge, {})
                        if "gradient" not in getattr(data.frame_mask, edge).model_fields_set and "gradient" in old_bar:
                            configuration["frame_mask"][edge]["gradient"] = old_bar["gradient"]
                        bar = configuration["frame_mask"][edge]
                        if "imageId" not in bar and "imageId" in old_bar:
                            bar["imageId"] = old_bar["imageId"]
                        # 旧客户端重存同一张图时保留适配方式，清除或换图时不继承。
                        if bar.get("imageId") and bar["imageId"] == old_bar.get("imageId") and "imageFit" in old_bar:
                            bar.setdefault("imageFit", old_bar["imageFit"])
            if cover_source is not None or (existing and any(
                previous_config.get(key) != value for key, value in configuration.items() if key != "description"
            )):
                previous = (existing.cover if existing else None) or {}
                values["cover"] = {**previous, "revision": str(uuid4()), "source": cover_source or previous.get("source", "builtin")}
            # 先按完整配置判断是否需要重绘封面，再拆出旧版不认识的字段，同行原子写入。
            fits = {}
            for edge, bar in configuration.get("frame_mask", {}).items():
                fit = bar.pop("imageFit", None)
                if fit and bar.get("imageId"):
                    fits[edge] = {"imageId": bar["imageId"], "imageFit": fit}
            values["frame_mask_fits"] = fits or None
            if existing:
                connection.execute(templates.update().where(templates.c.template_id == template_id).values(**values))
            else:
                connection.execute(templates.insert().values(template_id=template_id, created_at=now, **values))
            row = connection.execute(select(templates).where(
                templates.c.template_id == template_id,
            )).one()
            result = to_template(row)
        return result
    except IntegrityError as exc:
        if exc.orig.args[0] == 1062:
            raise HTTPException(409, "模板名称已存在，请使用其他名称") from None
        raise


def templates_using(sprite_id: str) -> list[str]:
    """按名称排序返回 `remotion` 轨道引用该 Sprite 的模板；按原始配置检查，无效模板里的引用同样计入。"""
    with initialize_schema().connect() as connection:
        rows = connection.execute(select(templates.c.name, templates.c.configuration)).all()
    return sorted(
        row.name for row in rows
        if isinstance(row.configuration, dict) and any(
            isinstance(track, dict) and track.get("target") == "remotion" and track.get("sprite_id") == sprite_id
            for track in row.configuration.get("tracks") or []
        )
    )


def delete_template(template_id: UUID) -> None:
    """事务删除指定模板；重复删除返回 404，不删除任何其他记录。"""
    key = str(template_id)
    target = templates.c.template_id == key
    with initialize_schema().begin() as connection:
        row = connection.execute(select(templates.c.cover).where(target).with_for_update()).first()
        if row is not None:
            connection.execute(delete(templates).where(target))
    # 只有删除已提交才能回收当前图片，否则事务回滚会留下仍可见却无法读取的模板。
    covers.delete_cover(key, had_publication=bool(row is not None and row.cover and row.cover.get("published_revision")))
    if row is None:
        raise HTTPException(404, "模板不存在")


def read_published_cover(template_id: UUID, if_none_match: str | None) -> tuple[str, bytes | None]:
    """ETag 和 PNG 对应同一已发布修订。命中条件请求时只查数据库。"""
    key = str(template_id)
    query = select(templates.c.cover).where(templates.c.template_id == key)
    with initialize_schema().connect() as connection:
        cover = connection.execute(query).scalar()
    if not cover or not cover.get("published_revision"):
        raise HTTPException(404, "暂无封面")
    revision = cover["published_revision"]
    etag = f'"{revision}"'
    if etag == if_none_match:
        return etag, None
    content = covers.published_image(key, revision, cover.get("object_id"))
    if content is None:
        raise HTTPException(404, detail={"code": "cover_object_missing"})
    return etag, content


def publish_cover(template_id: UUID, revision: UUID, content: bytes, refresh: bool = False) -> TemplateCover:
    """锁住目标版本并上传独立私有对象，数据库提交后固定 API 地址才切换到该对象。"""
    payload = covers.encode_cover(content)
    key = str(template_id)
    published = str(uuid5(revision, "refresh-cover")) if refresh else str(revision)
    engine = initialize_schema()
    target = templates.c.template_id == key
    locked = select(templates.c.cover).where(target).with_for_update()
    with engine.connect() as connection:
        row = connection.execute(locked).first()
        if row is None:
            raise HTTPException(404, "模板不存在")
        current = TemplateCover.model_validate(row.cover) if row.cover else TemplateCover(revision=key)
        if current.published_revision == current.revision == published:
            return current
        if current.revision != str(revision):
            raise HTTPException(409, "模板画面已更新，请刷新后重试")
        object_id = str(uuid4())
        object_key = f"{covers.object_prefix(key)}/{object_id}.png"
        result = TemplateCover(revision=published, published_revision=published,
                               source=current.source, url=f"/template/{key}/cover")
        connection.execute(templates.update().where(target).values(cover={**result.model_dump(), "object_id": object_id}))
        try:
            covers.upload_cover(object_key, payload, published)
            connection.commit()
            return result
        except (HTTPException, SQLAlchemyError) as exc:
            publish_error = exc

    # COMMIT 的回执可能丢失。等原事务结束再确认选中的对象，只清理自己的未发布尝试。
    with engine.connect() as connection:
        actual = connection.execute(locked).scalar() or {}
    # 若 COMMIT 回执丢失后另一版本已发布，本图可能曾被读者选中，保留到模板删除。
    if actual.get("object_id") != object_id and (
        isinstance(publish_error, HTTPException) or not actual
        or actual.get("published_revision", "") in (current.published_revision, published)
    ):
        covers.discard_upload(object_key)
    if actual.get("published_revision") == actual.get("revision") == published:
        return TemplateCover.model_validate(actual)
    raise publish_error
