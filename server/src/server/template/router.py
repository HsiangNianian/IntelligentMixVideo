"""模板 API：Protobuf 保存与 JSON/Protobuf 读取；几何蒙版 MP4 支持单段字节范围读取。"""

from uuid import UUID
from typing import Annotated
import logging
import re
import subprocess

from fastapi import APIRouter, File, Form, HTTPException, Path, Query, Request, Response, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from generated.imv.template.v1 import template_pb2 as pb
from google.protobuf.json_format import MessageToDict, ParseDict
from google.protobuf.message import DecodeError, Message
from pydantic import Json, ValidationError
from starlette.concurrency import run_in_threadpool

from . import covers, images, store
from .schema import Template, TemplateCover, TemplateSave
from .preview_mask import PreviewCircleMask, PreviewMask, circle_mask_video, mask_video

# 静态预览资源必须放在 UUID 详情路径之前，无效果目录接口。
router = APIRouter(prefix="/template", tags=["模板管理"])
PROTOBUF_MEDIA_TYPE = "application/x-protobuf"
# 保存请求仍使用二进制，成功响应默认 JSON，并保留旧客户端的二进制格式。
PROTOBUF_CONTENT = {PROTOBUF_MEDIA_TYPE: {"schema": {"type": "string", "format": "binary"}}}
RESPONSE_CONTENT = {"application/json": {"schema": {"type": "object"}}, **PROTOBUF_CONTENT}


def _cover_link(request: Request, template_id: UUID, cover: TemplateCover | None) -> None:
    """按读取者访问的服务地址生成可分享链接，保留升级前已发布的 ZOS 直链。"""
    if cover and cover.url == f"/template/{template_id}/cover":
        cover.url = str(request.url_for("get_cover", template_id=template_id))


def _template_message(request: Request, template: Template) -> pb.TemplateRecord:
    """将经过业务校验的模板转换为生成的 Protobuf 消息。"""
    _cover_link(request, template.template_id, template.cover)
    data = template.model_dump(mode="json")
    if template.cover:
        data["cover"] = template.cover.model_dump()
    data["tracks"] = {"tracks": data["tracks"]}
    return ParseDict(data, pb.TemplateRecord())


def _template_response(request: Request, message: Message, status_code: int = 200) -> Response:
    """旧客户端的单一 Protobuf Accept 保留二进制，其余请求默认 JSON，缓存按 Accept 区分。"""
    if request.headers.get("accept", "").strip().lower() == PROTOBUF_MEDIA_TYPE:
        return Response(
            content=message.SerializeToString(), media_type=PROTOBUF_MEDIA_TYPE,
            status_code=status_code, headers={"Vary": "Accept"},
        )
    return JSONResponse(
        content=MessageToDict(message, always_print_fields_with_no_presence=True),
        status_code=status_code, headers={"Vary": "Accept"},
    )


@router.get("", response_class=JSONResponse, responses={200: {"content": RESPONSE_CONTENT}})
def list_templates(request: Request) -> Response:
    """默认返回共享模板库的 JSON 列表，空库返回空数组。"""
    templates = store.list_templates()
    for template in templates:
        _cover_link(request, template.template_id, template.cover)
    return _template_response(request, pb.ListTemplatesResponse(
        templates=[ParseDict(template.model_dump(mode="json", exclude_none=True), pb.TemplateSummary()) for template in templates],
    ))


@router.post(
    "",
    response_class=JSONResponse,
    responses={
        200: {"content": RESPONSE_CONTENT},
        201: {"content": RESPONSE_CONTENT},
    },
    openapi_extra={"requestBody": {"required": True, "content": PROTOBUF_CONTENT}},
)
async def save_template(request: Request) -> Response:
    """解析 Protobuf 保存消息；无 ID 创建，有 ID 完整更新。"""
    if request.headers.get("content-type", "").split(";", 1)[0].strip() != PROTOBUF_MEDIA_TYPE:
        raise HTTPException(status_code=415, detail="请使用 application/x-protobuf")
    message = pb.SaveTemplateRequest()
    try:
        message.ParseFromString(await request.body())
    except DecodeError as exc:
        raise HTTPException(status_code=400, detail="Protobuf 请求内容无效") from exc
    data = MessageToDict(message, preserving_proto_field_name=True)
    # 空蒙版消息表示明确移除；省略字段仍由存储层保留旧客户端的已有配置。
    if data.get("frame_mask") == {}:
        data["frame_mask"] = None
    if "tracks" in data:
        data["tracks"] = data["tracks"].get("tracks", [])
        for track in data["tracks"]:
            track.setdefault("duration", None)
    source = data.pop("cover_source", None)
    if source is not None and not re.fullmatch(r"builtin|unavailable|[a-f0-9]{64}", source):
        raise HTTPException(422, "封面素材标识无效")
    try:
        validated = TemplateSave.model_validate(data)
    except ValidationError as exc:
        errors = [{**error, "loc": ("body", *error["loc"])} for error in exc.errors()]
        raise RequestValidationError(errors) from exc
    result = await run_in_threadpool(store.save_template, validated, source)
    return _template_response(
        request, pb.SaveTemplateResponse(template=_template_message(request, result)),
        status_code=200 if validated.template_id else 201,
    )


def _preview_mask_response(content: bytes, request: Request) -> Response:
    """复用编码字节回答单段 Range；非法或多段忽略，无法满足返回 416，不产生磁盘文件。"""
    headers = {"Accept-Ranges": "bytes", "Cache-Control": "public, max-age=86400"}
    match = re.fullmatch(r"bytes=([0-9]*)-([0-9]*)", request.headers.get("range", "").strip(), re.IGNORECASE)
    # 没有 ETag/Last-Modified 可匹配 If-Range，须返回完整资源，不能将新片段拼入旧缓存。
    if match and any(match.groups()) and "if-range" not in request.headers:
        try:
            first, last = (int(value) if value else None for value in match.groups())
        except ValueError:
            # 超出 Python 十进制位数限制时忽略 Range，不能让外部请求触发 500。
            return Response(content, media_type="video/mp4", headers=headers)
        if first is None or last is None or first <= last:
            size = len(content)
            start = first if first is not None else max(0, size - last)
            end = min(last, size - 1) if first is not None and last is not None else size - 1
            if start >= size:
                return Response(status_code=416, headers={"Accept-Ranges": "bytes", "Content-Range": f"bytes */{size}"})
            headers["Content-Range"] = f"bytes {start}-{end}/{size}"
            return Response(content[start:end + 1], status_code=206, media_type="video/mp4", headers=headers)
    return Response(content, media_type="video/mp4", headers=headers)


@router.get("/preview-mask", response_class=Response)
def preview_mask(params: Annotated[PreviewMask, Query()], request: Request) -> Response:
    """在线程池里生成 SDK 的圆角蒙版；只接受有界几何，不访问用户视频或数据库。"""
    try:
        content = mask_video(**params.model_dump())
    except (OSError, subprocess.SubprocessError) as exc:
        logging.getLogger(__name__).exception("Preview mask encoding failed")
        raise HTTPException(status_code=503, detail="圆角预览蒙版生成失败，请检查服务端 FFmpeg 后重试") from exc
    return _preview_mask_response(content, request)


@router.get("/preview-circle-mask", response_class=Response)
def preview_circle_mask(params: Annotated[PreviewCircleMask, Query()], request: Request) -> Response:
    """仅按示意圆形生成预览资源，不检测人脸、不读取源视频或写入模板。"""
    try:
        content = circle_mask_video(**params.model_dump())
    except (OSError, subprocess.SubprocessError) as exc:
        logging.getLogger(__name__).exception("Preview circle mask encoding failed")
        raise HTTPException(status_code=503, detail="圆形预览蒙版生成失败，请检查服务端 FFmpeg 后重试") from exc
    return _preview_mask_response(content, request)


@router.post("/frame-mask-images", status_code=201)
async def upload_frame_mask_image(
    file: Annotated[UploadFile, File()], crop: Annotated[Json[images.ImageCrop] | None, Form()] = None,
) -> dict[str, str | bool]:
    """旧客户端省略选区时保留原比例及回执，过渡版本提交的选区仍须校验和裁剪。"""
    try:
        content = await file.read(images.MAX_IMAGE_BYTES + 1)
        if len(content) > images.MAX_IMAGE_BYTES:
            raise HTTPException(413, "图片超过上传大小限制")
        try:
            image_id = await run_in_threadpool(images.save_image, content, crop)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        return {"imageId": image_id, "cropped": True} if crop is not None else {"imageId": image_id}
    finally:
        await file.close()


@router.post("/frame-mask-images/crop", status_code=201)
async def upload_frame_mask_crop(
    file: Annotated[UploadFile, File()], crop: Annotated[Json[images.ImageCrop], Form()],
) -> dict[str, str | bool]:
    """手动裁剪走独立路径且必须提供选区，旧服务端无法将请求当作普通上传。"""
    return await upload_frame_mask_image(file, crop)


@router.get("/frame-mask-images/{image_id}")
def get_frame_mask_image(image_id: Annotated[str, Path(pattern=r"^[a-f0-9]{64}$")]) -> Response:
    """代理固定存储目录的 PNG，支持跨设备预览和浏览器不可变缓存；不接受任意外部 URL。"""
    # 未提供 Origin 或来源未获允许时也要隔离缓存，避免后续预览复用缺少跨域许可的响应。
    return Response(images.read_image(image_id), media_type="image/png",
                    headers={"Cache-Control": "public, max-age=31536000, immutable", "Vary": "Origin"})


@router.get("/{template_id}", response_class=JSONResponse, responses={200: {"content": RESPONSE_CONTENT}})
def get_template(template_id: UUID, request: Request) -> Response:
    """按 URL 中的 UUID 返回模板及服务端效果快照。"""
    template = store.get_template(template_id)
    return _template_response(request, pb.GetTemplateResponse(template=_template_message(request, template)))


@router.delete("/{template_id}", status_code=204)
def delete_template(template_id: UUID) -> None:
    """按 URL 中的 UUID 删除模板，成功返回空响应。"""
    store.delete_template(template_id)


@router.put("/{template_id}/cover/{revision}")
async def upload_cover(template_id: UUID, revision: UUID, request: Request, file: Annotated[UploadFile, File()],
                       refresh: Annotated[bool, Form()] = False):
    """客户端与存量补图共用；校验图片后发布，返回始终读取最新版的分享地址。"""
    try:
        content = await file.read(covers.MAX_BYTES + 1)
        if len(content) > covers.MAX_BYTES:
            raise HTTPException(413, "封面图片过大")
        cover = await run_in_threadpool(store.publish_cover, template_id, revision, content, refresh)
        _cover_link(request, template_id, cover)
        return cover
    finally:
        await file.close()


@router.get("/{template_id}/cover")
def get_cover(template_id: UUID, request: Request) -> Response:
    """按已发布版本验证客户端缓存，只有版本变化才从 ZOS 读取 PNG。"""
    etag, content = store.read_published_cover(template_id, request.headers.get("if-none-match"))
    headers = {"ETag": etag, "Cache-Control": "private, no-cache"}
    if content is None:
        return Response(status_code=304, headers=headers)
    return Response(content, media_type="image/png", headers=headers)
