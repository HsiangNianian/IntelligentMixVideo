"""异步合成 API；受理先持久化，查询状态、成片地址及本机文件执行日志。"""

from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from starlette.datastructures import UploadFile as StarletteUploadFile

from ..client_config import parse_config
from .settings import ClientSettings
from . import client_overlay, execution_log, material_upload, qwen_tts, store
from .schema import (
    AcceptedResponse,
    CompositionRequest,
    MatchCallback,
    MaterialCheckRequest,
    MaterialCheckResponse,
    MaterialUploadResponse,
    OverlayUploadResponse,
    PlaygroundRequest,
    TaskResponse,
    TtsSynthesizeRequest,
    TtsSynthesizeResponse,
)
from .segmented import SegmentedRequest
from . import storyboard_subtitles

router = APIRouter(prefix="/api/v1/video-compositions", tags=["video-composition"])

# multipart 头部与边界字段的额外预算，用于在 Starlette 落盘解析前提前截断超大请求体。
MAX_MULTIPART_OVERHEAD_BYTES = 2 * 1024 * 1024


class _MultipartTooLarge(Exception):
    """流式接收 multipart 请求体超过上限时中止解析。"""


async def read_bounded_multipart(request: Request, *, max_file_bytes: int, limit_detail: str):
    """在 multipart 解析落盘前同时校验 Content-Length 与流式接收总字节，阻止超大上传撑爆临时目录。"""
    max_body_bytes = max_file_bytes + MAX_MULTIPART_OVERHEAD_BYTES
    raw_length = request.headers.get("content-length")
    if raw_length is not None:
        try:
            declared = int(raw_length)
        except ValueError:
            declared = -1
        if declared > max_body_bytes:
            raise HTTPException(413, limit_detail)

    received = 0
    raw_receive = request._receive

    async def bounded_receive():
        nonlocal received
        message = await raw_receive()
        if message.get("type") == "http.request":
            received += len(message.get("body") or b"")
            if received > max_body_bytes:
                raise _MultipartTooLarge()
        return message

    request._receive = bounded_receive
    try:
        return await request.form()
    except _MultipartTooLarge as exc:
        raise HTTPException(413, limit_detail) from exc
    finally:
        request._receive = raw_receive


def client_config(value: Annotated[str | None, Header(alias="X-IMS-Config")] = None) -> ClientSettings | None:
    """从请求头读取 IMS 凭据，避免进入持久化业务请求和执行日志。"""
    return parse_config(value, ClientSettings)


Config = Annotated[ClientSettings | None, Depends(client_config)]


@router.post("", status_code=200, response_model=AcceptedResponse)
async def create_composition(payload: CompositionRequest, request: Request, response: Response, config: Config) -> AcceptedResponse:
    """持久化后按模式准备画面与文字，共用 IMS、ZOS 和终态通知；携带 requestId 时幂等去重。"""
    record = await request.app.state.video_composition.accept_composition(payload, str(request.base_url).rstrip("/"), await request.json(), config=config)
    response.headers["Location"] = f"/api/v1/video-compositions/{record['task_id']}"
    return AcceptedResponse(data=record["task_id"])


@router.post("/segmented", status_code=200, response_model=AcceptedResponse)
async def create_segmented(payload: SegmentedRequest, request: Request, response: Response, config: Config) -> AcceptedResponse:
    """ME 和 TC 共用分段入口，返回普通合成的任务 ID 和查询地址。"""
    record = await request.app.state.video_composition.accept_segmented(
        payload, str(request.base_url).rstrip("/"), await request.json(), config=config,
    )
    response.headers["Location"] = f"/api/v1/video-compositions/{record['task_id']}"
    return AcceptedResponse(data=record["task_id"])


@router.post("/storyboard-subtitles", summary="按分镜时长切片并提取字幕关键词")
async def prepare_storyboard_subtitles(
    payload: storyboard_subtitles.StoryboardSubtitleRequest,
) -> storyboard_subtitles.StoryboardSubtitles:
    """在端侧渲染透明层前调用一次，返回整片时钟下的单行字幕及高亮词。"""
    return await storyboard_subtitles.prepare(payload)


@router.post("/playground", status_code=200, response_model=AcceptedResponse)
async def create_playground(payload: PlaygroundRequest, request: Request, response: Response, config: Config) -> AcceptedResponse:
    """从固定样本创建新模板渲染任务，状态与成片仍由原查询接口返回。"""
    record = await request.app.state.video_composition.accept_playground(payload, str(request.base_url).rstrip("/"), config=config)
    response.headers["Location"] = f"/api/v1/video-compositions/{record['task_id']}"
    return AcceptedResponse(data=record["task_id"])


@router.post(
    "/overlays",
    status_code=201,
    response_model=OverlayUploadResponse,
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {
                "multipart/form-data": {
                    "schema": {
                        "type": "object",
                        "required": ["file"],
                        "properties": {"file": {"type": "string", "format": "binary"}},
                    }
                }
            },
        }
    },
)
async def upload_overlay(request: Request) -> OverlayUploadResponse:
    """接收端侧渲染的透明 WebM，先在入站阶段限制请求体体积，再核验并无损重封装上传 ZOS 供复用。"""
    max_bytes = client_overlay.MAX_OVERLAY_BYTES
    form = await read_bounded_multipart(
        request,
        max_file_bytes=max_bytes,
        limit_detail=f"透明叠加视频超过大小限制（最大 {max_bytes // (1024 * 1024)} MiB）",
    )
    try:
        file = form.get("file")
        if not isinstance(file, StarletteUploadFile):
            raise HTTPException(422, "缺少上传文件字段 file")
        return OverlayUploadResponse.model_validate(await client_overlay.upload_overlay(file))
    finally:
        await form.close()


@router.post("/materials/check", status_code=200, response_model=MaterialCheckResponse)
async def check_materials(payload: MaterialCheckRequest) -> MaterialCheckResponse:
    """按客户端计算的 SHA-256 批量探测 ZOS 已有镜头素材，命中即秒传复用。"""
    results = await material_upload.check_materials([item.model_dump() for item in payload.items])
    return MaterialCheckResponse.model_validate({"items": results})


@router.post(
    "/materials",
    status_code=201,
    response_model=MaterialUploadResponse,
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {
                "multipart/form-data": {
                    "schema": {
                        "type": "object",
                        "required": ["file"],
                        "properties": {
                            "file": {"type": "string", "format": "binary"},
                            "sha256": {"type": "string"},
                        },
                    }
                }
            },
        }
    },
)
async def upload_material(request: Request) -> MaterialUploadResponse:
    """接收本地镜头视频或图片，先在入站阶段限制请求体体积，再核验完整性与可选 SHA-256 去重上传至 ZOS。"""
    max_bytes = material_upload.MAX_MATERIAL_BYTES
    form = await read_bounded_multipart(
        request,
        max_file_bytes=max_bytes,
        limit_detail=f"素材文件超过大小限制（最大 {max_bytes // (1024 * 1024)} MiB）",
    )
    try:
        file = form.get("file")
        if not isinstance(file, StarletteUploadFile):
            raise HTTPException(422, "缺少上传文件字段 file")
        raw_sha256 = form.get("sha256")
        expected_sha256 = raw_sha256 if isinstance(raw_sha256, str) else None
        return MaterialUploadResponse.model_validate(
            await material_upload.upload_material(file, expected_sha256=expected_sha256)
        )
    finally:
        await form.close()


@router.post("/tts", status_code=201, response_model=TtsSynthesizeResponse)
async def synthesize_tts(payload: TtsSynthesizeRequest) -> TtsSynthesizeResponse:
    """调用千问 qwen3-tts-flash 按分镜时长合成配音 WAV 并去重发布至 ZOS，返回可直接回填的 audioUrl。"""
    shots = [(item.text, round(item.duration_seconds * 10)) for item in payload.shots]
    result = await qwen_tts.synthesize_to_zos(shots, voice=payload.voice, language_type=payload.language_type)
    return TtsSynthesizeResponse.model_validate(result)


@router.post("/{task_id}/segment-match-callback")
async def segment_match_callback(
    task_id: UUID, payload: MatchCallback, request: Request,
    token: str = Query(default="", max_length=200),
) -> dict:
    """验证任务令牌并持久化匹配结果；重复或迟到回调确认收件，不重复渲染。"""
    await request.app.state.video_composition.receive_match_callback(str(task_id), token, payload, await request.json())
    return {"status": "ok"}


@router.get("/{task_id}", response_model=TaskResponse)
async def get_composition(task_id: UUID, request: Request, config: Config) -> TaskResponse:
    """失败任务返回 200；新任务返回 ZOS 地址，旧任务取 IMS 地址失败返回 503。"""
    record = await request.app.state.video_composition.sync(store.get, str(task_id))
    if record is None:
        raise HTTPException(404, "合成任务不存在")
    return await request.app.state.video_composition.response(record, config=config)


@router.get("/{task_id}/logs", summary="查询任务日志")
def get_composition_logs(
    task_id: UUID,
    module: Annotated[
        Literal["request", "template", "asr", "segmentation", "matching", "timeline", "remotion", "ims", "zos", "error"],
        Query(description="选择日志模块；error 返回该任务全部详细错误文件。"),
    ],
) -> dict:
    """读取本机已落盘日志，不查询数据库；九模块保留字段内引用，error 返回文件名与完整正文。

    供开发和运维排障，无鉴权；未落盘或已清理的任务目录返回 404，不等待日志队列。
    """
    result = execution_log.query_log(str(task_id), module)
    if result is None:
        raise HTTPException(404, "任务日志不可用：尚未落盘、已清理或任务不存在")
    return result
