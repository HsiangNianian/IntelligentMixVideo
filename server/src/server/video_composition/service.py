"""单进程合成调度：持久化阶段、有限恢复和异步上游调用，退出收束任务与后台日志。"""

import asyncio
from collections.abc import Awaitable, Callable
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from functools import partial
import logging
import json
import secrets
import shutil
from time import perf_counter
from uuid import NAMESPACE_URL, uuid4, uuid5

import httpx
from fastapi import HTTPException
from jsonschema import Draft202012Validator, ValidationError as SchemaValidationError
from pydantic import SecretStr, TypeAdapter
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from ..segmentation import segment, translate
from ..segmentation.segmentation import _is_english
from ..segmentation.settings import Settings as SegmentationSettings
from ..template.store import get_template
from . import client_overlay, ims, media, playground, public_http, remotion, store, subtitle_capacity, zos
from .errors import CompositionError, remaining
from .execution_log import close_logs, exception_details, log_dispatch_error, recover_logs
from .matching import Matching, payload, validated_matches
from .playback import material_intervals, visible_split_intervals
from .schema import CompositionRequest, MatchCallback, MatchedSegment, PlaygroundRequest, PositiveSeconds, Segment, TaskResponse
from .segmented import SegmentedRequest, plan_groups, static_template
from .settings import DEFAULT_COMPOSITION_CONCURRENCY, ClientSettings, Settings, ZosSettings
from .text_events import _subtitle_text
from .timeline import build_timeline, validate_segments
from .frame_mask import upload_mask
from . import avatar, split_screen

logger = logging.getLogger(__name__)

# 首次失败后再投递三次；等待时间落库，由已有调度器恢复，不占用执行名额。
NOTIFICATION_RETRY_DELAYS = (5, 15, 45)
# 每条译文含首次翻译、最多两次精简，网络重试仍由翻译客户端控制。
TRANSLATION_MAX_ATTEMPTS = 3


def render_preflight(config: ClientSettings | None = None) -> Settings:
    """只检查合成与转存依赖，操练场不依赖已经完成的内容准备服务。"""
    settings = Settings(**config.model_dump()) if config is not None else Settings()
    ZosSettings()
    if shutil.which("ffmpeg") is None:
        raise RuntimeError("缺少 FFmpeg，无法提取视频第 3 帧")
    return settings


def preflight(request: CompositionRequest, config: ClientSettings | None = None) -> Settings:
    """只检查本模式使用的配置和媒体工具，不执行成本调用。"""
    settings = render_preflight(config)
    if request.needs_matching and settings.match_base_url is None:
        raise ValueError("缺少素材匹配配置")
    if request.overlay_url is not None:
        client_overlay.require_libvpx_decoders()
    if (request.composition_mode in ("standard", "segmented") or request.overlay_url is not None or any(item.type == "video" for item in request.materials)) and shutil.which("ffprobe") is None:
        raise RuntimeError("缺少 FFprobe，无法读取视频时长")
    if request.composition_mode != "materials_silent":
        if request.text or (request.title and request.title.strip()):
            SegmentationSettings()
        if request.composition_mode == "segmented":
            return settings
        from ..asr.asr import settings as asr_settings

        if not asr_settings.dashscope_api_key.get_secret_value().strip():
            raise ValueError("缺少 ASR 配置")
    elif request.title and request.title.strip():
        SegmentationSettings()
    return settings


def deadline(seconds: float) -> str:
    """持久化带时区截止时间，重启不重置预算。"""
    return (datetime.now(UTC) + timedelta(seconds=seconds)).isoformat()


class LostOwnership(Exception):
    """条件更新失败后停止本执行，迟到结果不得覆盖终态或发起云端提交。"""


class ClientConfigMissing(HTTPException):
    """客户端 IMS 凭据只存在于任务内存中，服务重启后没有快照可用。

    查询可携带请求头重试，因此保持 503；终态通知没有补带凭据的途径，调用方据此判定为最终失败。
    """

    def __init__(self, message: str):
        """固定使用 503，避免查询把可重试的缺配置与任务本身失败混淆。"""
        super().__init__(503, message)


class Runtime:
    """有界并发的进程内调度器；数据库是任务来源，HTTP 查询不会启动处理。"""

    def __init__(self):
        """保留后台协程与线程引用；同一应用进程只有一个调度器。"""
        self.settings: Settings | None = None
        self.active: dict[str, asyncio.Task] = {}
        self.client_configs: dict[str, ClientSettings] = {}
        self.threads: set[asyncio.Task] = set()
        self.thread_limit = asyncio.Semaphore(8)
        self.stopping = False
        self.dispatcher: asyncio.Task | None = None
        self.wake = asyncio.Event()
        # 同进程幂等受理串行，避免重试覆盖首次受理时绑定的内存凭据。
        self.idempotent_submissions = asyncio.Lock()

    async def sync(self, function, *args, **kwargs):
        """在线程中运行完整同步操作；调用方取消后继续跟踪线程，连接不跨 await。"""
        async def invoke():
            """占有并发额度直到真实线程结束；退出后不启动尚在排队的工作。"""
            async with self.thread_limit:
                if self.stopping:
                    raise asyncio.CancelledError
                return await asyncio.to_thread(function, *args, **kwargs)

        task = asyncio.create_task(invoke())
        self.threads.add(task)
        task.add_done_callback(self._thread_done)
        return await asyncio.shield(task)

    def _thread_done(self, task: asyncio.Task) -> None:
        """回收完成引用并消费取消后线程异常，不打印可能包含凭证的原始消息。"""
        self.threads.discard(task)
        if not task.cancelled():
            task.exception()

    async def start(self) -> None:
        """建表并恢复未完成的日志快照，再从持久化非终态开始有限恢复。"""
        await self.sync(store.initialize_schema)
        await self.sync(recover_logs)
        self.dispatcher = asyncio.create_task(self._dispatch())

    async def close(self) -> None:
        """先停止任务和提交线程，再写完后台日志；返回后方可关闭共享 Engine。"""
        self.stopping = True
        tasks = [*self.active.values(), *([self.dispatcher] if self.dispatcher else [])]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.gather(*tuple(self.threads), return_exceptions=True)
        await asyncio.to_thread(close_logs)
        self.active.clear()
        self.client_configs.clear()

    async def accept(self, request: CompositionRequest, callback_base_url: str, raw_request: dict | None = None, *, config: ClientSettings | None = None, prepared: dict | None = None, task_id: str | None = None) -> dict:
        """优先保存配置的公网地址；配置检查和事务成功后才返回 ID，由后台继续处理。"""
        if self.stopping:
            raise HTTPException(503, "合成服务正在停止")
        try:
            if prepared is not None and prepared.get("playground"):
                settings = await self.sync(render_preflight, config)
            else:
                settings = await self.sync(preflight, request, config)
        except (ValueError, RuntimeError):
            raise HTTPException(503, "视频合成配置或媒体工具不可用，请检查服务端环境") from None
        # 调度器只保留运行策略；每项云端凭据绑定独立任务，不充当其他任务的默认值。
        self.settings = settings.model_copy(update={key: SecretStr("") for key in ("ims_access_key_id", "ims_access_key_secret", "ims_security_token")})
        callback_base_url = settings.composition_public_base_url or callback_base_url
        task_id = task_id or str(uuid4())
        output = settings.output()
        if config is not None:
            output["client_config"] = True
            self.client_configs[task_id] = config
        try:
            saved_request = request.model_dump(mode="json", by_alias=True)
            # 旧进程按字段是否存在决定匹配。普通口播只在执行快照里省略空列表，保留原始 JSON 供幂等比对。
            if "materials" not in request.model_fields_set or (
                prepared is None and request.composition_mode == "standard" and not request.materials
            ):
                saved_request.pop("materials")
            record = await self.sync(store.create, saved_request, output, callback_base_url, raw_request,
                                     task_id=task_id,
                                     **({"prepared": prepared} if prepared is not None else {}))
        except BaseException:
            self.client_configs.pop(task_id, None)
            raise
        self.wake.set()
        return record

    async def accept_composition(self, payload: CompositionRequest, callback_base_url: str, raw_request: dict, *,
                                 config: ClientSettings | None = None) -> dict:
        """普通合成支持可选 requestId 幂等键：同键同输入返回原任务，换输入返回 409。"""
        if payload.request_id is None:
            return await self.accept(payload, callback_base_url, raw_request, config=config)
        task_id = str(uuid5(NAMESPACE_URL, f"imv:composition:{payload.request_id}"))
        submit = partial(self.accept, payload, callback_base_url, raw_request, config=config, task_id=task_id)
        return await self._accept_once(task_id, raw_request, submit, "该合成请求 ID 已用于其他输入")

    async def accept_segmented(self, payload: SegmentedRequest, callback_base_url: str, raw_request: dict, *,
                               config: ClientSettings | None = None) -> dict:
        """分段请求用独立的幂等键空间，重试时原样比对首次提交的 JSON。"""
        async def submit(task_id: str | None = None) -> dict:
            """仅新任务解析模板映射并固定媒体顺序。"""
            request, prepared = payload.snapshot()
            return await self.accept(request, callback_base_url, raw_request, config=config,
                                     prepared=prepared, task_id=task_id)

        if payload.request_id is None:
            return await submit()
        task_id = str(uuid5(NAMESPACE_URL, f"imv:segmented:{payload.request_id}"))
        return await self._accept_once(task_id, raw_request, partial(submit, task_id), "该分段请求 ID 已用于其他输入")

    async def accept_playground(self, payload: PlaygroundRequest, callback_base_url: str, *, config: ClientSettings | None = None) -> dict:
        """相同请求 UUID 返回已持久化的任务；不同输入复用该键返回 409，不重复渲染。"""
        if payload.request_id is None:
            return await self._accept_playground(payload, callback_base_url, config=config)
        task_id = str(uuid5(NAMESPACE_URL, f"imv:playground:{payload.request_id}"))
        submit = partial(self._accept_playground, payload, callback_base_url, config=config, task_id=task_id)
        return await self._accept_once(task_id, payload.model_dump(mode="json", by_alias=True), submit,
                                       "该操练场请求 ID 已用于其他样本或模板")

    async def _accept_once(self, task_id: str, raw_request: dict, submit: Callable[[], Awaitable[dict]],
                           conflict: str) -> dict:
        """同键提交共用首次成功落库的任务，冲突时保留原任务和凭据。"""

        async def replay() -> dict | None:
            """受理前查已有快照；不重新读取样本、模板或配置，也不替换任务凭据。"""
            record = await self.sync(store.get, task_id)
            if record is not None and record["data"].get("raw_request") != raw_request:
                raise HTTPException(409, conflict)
            return record

        async with self.idempotent_submissions:
            record = await replay()
            if record is not None:
                return record
            try:
                return await submit()
            except IntegrityError:
                # 数据库主键也约束其他运行实例的竞争；只恢复真实已落库的同一请求。
                record = await replay()
                if record is None:
                    raise
                return record

    async def _accept_playground(self, payload: PlaygroundRequest, callback_base_url: str, *, config: ClientSettings | None = None, task_id: str | None = None) -> dict:
        """冻结样本和本次模板后原子入队；不继承来源任务的渲染结果、回调或凭据。"""
        prepared = await self.sync(playground.prepared_sample, payload)
        request = CompositionRequest.from_snapshot(prepared.pop("request"))
        template = await self.sync(get_template, request.style_id)
        # 编辑器取景不进入操练场或普通合成的冻结模板。
        prepared["template"] = template.model_dump(mode="json", by_alias=True, exclude={"avatar_preview"})
        try:
            prepared["remotion"] = await remotion.snapshot(template)
            await remotion.require_environment({**prepared, "request": request.model_dump(mode="json", by_alias=True)})
        except CompositionError as exc:
            raise HTTPException(503 if exc.error["code"] == "remotion_render_environment_unavailable" else 422,
                                exc.error["message"]) from None
        return await self.accept(request, callback_base_url, payload.model_dump(mode="json", by_alias=True),
                                 config=config, prepared=prepared, task_id=task_id)

    async def log(self, record: dict, event: str, **details) -> None:
        """追加查询/外部调用诊断；日志存储失败只记进程日志，不掩盖原响应或改变终态。"""
        try:
            await self.sync(store.add_log, record, event, details)
        except Exception as exc:
            logger.error("合成任务 %s 执行日志未保存：%s", record["task_id"], type(exc).__name__)

    async def step(self, record: dict, name: str, operation, inputs: dict):
        """记录实际异步/线程步骤的输入、输出与根因；返回原对象，保持原异常与取消语义。"""
        await self.log(record, "step_started", step=name, input=inputs)
        started = perf_counter()
        try:
            try:
                output = await operation()
            finally:
                # 独立数值日志不带步骤输入/输出；失败与取消也记录实际消耗的时间。
                logger.info("Composition performance task_id=%s stage=%s elapsed_ms=%.3f",
                            record["task_id"], name, (perf_counter() - started) * 1000)
        except asyncio.CancelledError:
            await self.log(record, "step_cancelled", step=name)
            raise
        except Exception as exc:
            await self.log(record, "step_failed", step=name, **exception_details(exc))
            raise
        await self.log(record, "step_finished", step=name, output=output)
        return output

    async def http_log(self, record: dict, step: str, response: httpx.Response) -> None:
        """记录真实匹配/通知 HTTP 输入输出，读取响应体后仍供原调用方使用，不记录鉴权头。"""
        await response.aread()
        request = response.request
        try:
            body = response.json()
        except ValueError:
            body = response.text
        await self.log(record, "http_response", step=step,
                       input={"method": request.method, "url": str(request.url),
                              "body": json.loads(request.content) if request.content else None},
                       output={"http_status": response.status_code, "body": body})

    async def response(self, record: dict, *, source: str = "query", config: ClientSettings | None = None) -> TaskResponse:
        """新成片复用持久 ZOS 地址；历史成片沿用 IMS 动态取址。"""
        result = None
        await self.log(record, "response_started", source=source, input={"task_id": record["task_id"]})
        saved = record["data"].get("result") or {}
        if record["status"] == "succeeded" and record["data"].get("zos_object_key") and saved.get("videoUrl"):
            result = {"videoUrl": saved["videoUrl"], "durationSeconds": saved["durationSeconds"]}
        elif (record["status"] == "succeeded" and source == "notification" and saved.get("videoUrl")
                and record["data"].get("video_url_expires_at", "") > datetime.now(UTC).isoformat()):
            result = {"videoUrl": saved["videoUrl"], "durationSeconds": saved["durationSeconds"]}
        elif record["status"] == "succeeded":
            # 客户端凭据只在任务内存中；重启后通知已无取址途径，查询仍可补带请求头重试。
            if source == "notification":
                config = self.client_configs.get(record["task_id"])
            if record["data"]["output"].get("client_config") and config is None:
                await self.log(record, "playback_failed", source=source, http_status=503, reason="client_config_missing")
                raise ClientConfigMissing("成片已完成，播放地址暂不可用，请携带客户端 IMS 配置后重试")
            try:
                settings = await self.sync(lambda: Settings(**config.model_dump()) if config is not None else Settings())
                provider = ims.IMS(settings, region_id=record["data"]["output"]["region_id"])
                async with asyncio.timeout(settings.composition_http_timeout_seconds):
                    url = await self.step(record, "playback", lambda: provider.result_url(record["data"]["result"]["mediaId"]),
                                          {"media_id": record["data"]["result"]["mediaId"], "source": source})
                result = {"videoUrl": url, "durationSeconds": record["data"]["result"]["durationSeconds"]}
            except Exception as exc:
                await self.log(record, "playback_failed", source=source, http_status=503, **exception_details(exc))
                raise HTTPException(503, "成片已完成，播放地址暂不可用，请稍后重试") from None
        # IMS 已返回成片时，后续等待取址与 ZOS 转存单独展示；持久化阶段保持兼容原恢复流程。
        stage = "uploading" if record["status"] == "processing" and record["stage"] == "rendering" and saved.get("mediaId") else record["stage"]
        response = TaskResponse(
            task_id=record["task_id"], status=record["status"], stage=stage,
            result=result, error=record["data"].get("error"),
            created_at=record["created_at"], updated_at=record["updated_at"],
        )
        await self.log(record, "response_ready", source=source, http_status=200,
                       result_module="zos" if record["data"].get("zos_object_key") else "ims",
                       output=response.model_dump(mode="json", by_alias=True))
        return response

    async def receive_match_callback(self, task_id: str, token: str, callback: MatchCallback, raw: dict | None = None) -> None:
        """用任务令牌鉴权并条件推进；早到、重复回调及补查竞争均由现有版本号收束。"""
        for _ in range(3):
            record = await self.sync(store.get, task_id)
            if record is None:
                raise HTTPException(404, "合成任务不存在")
            data = record["data"]
            expected = data.get("match_callback_token")
            if not expected or not secrets.compare_digest(token.encode(), expected.encode()):
                raise HTTPException(403, "匹配回调令牌无效")
            if data.get("match_id") and data["match_id"] != callback.taskId:
                raise HTTPException(409, "匹配任务 ID 不符")
            await self.log(record, "match_callback_received", output=raw if raw is not None else callback.model_dump(mode="json"))
            if record["stage"] != "matching" or record["status"] in ("succeeded", "failed"):
                await self.log(record, "match_callback_processed", output={"http_status": 200, "status": "ok", "ignored": True})
                return
            if callback.status == "success":
                try:
                    matches = validated_matches(data["segmentation"]["segments"], callback.result.model_dump())
                except (ValueError, KeyError, TypeError):
                    await self.log(record, "match_callback_rejected", http_status=422, reason="匹配结果与输入切片不一致")
                    raise HTTPException(422, "匹配结果与输入切片不一致") from None
                updated = await self.sync(store.advance, record, "assembling", matches=matches, match_id=callback.taskId)
            else:
                updated = await self.sync(store.advance, record, "failed", status="failed", match_id=callback.taskId,
                                          error={"code": "matching_failed", "message": "素材匹配任务失败", "stage": "matching"})
            if updated is not None:
                await self.log(updated, "match_callback_processed", output={"http_status": 200, "status": "ok"})
                self.wake.set()
                return
        raise HTTPException(503, "匹配回调暂未保存，请重试")

    async def _dispatch(self) -> None:
        """按可用名额扫描数据库；故障时暂停推进并保留可恢复状态，不无限创建协程。"""
        while not self.stopping:
            self.wake.clear()
            try:
                capacity = (self.settings.composition_concurrency if self.settings else DEFAULT_COMPOSITION_CONCURRENCY) - len(self.active)
                if capacity > 0:
                    records = await self.sync(store.pending, list(self.active), capacity)
                    if records and self.settings is None and any(not item["data"]["output"].get("client_config") for item in records):
                        settings = await self.sync(Settings)
                        self.settings = settings.model_copy(update={key: SecretStr("") for key in ("ims_access_key_id", "ims_access_key_secret", "ims_security_token")})
                        records = records[:self.settings.composition_concurrency]
                    for record in records:
                        task = asyncio.create_task(self._execute(record))
                        self.active[record["task_id"]] = task
            except Exception as exc:
                await self.sync(log_dispatch_error, exc)
            try:
                await asyncio.wait_for(self.wake.wait(), timeout=2)
            except TimeoutError:
                pass

    async def _execute(self, record: dict) -> None:
        """每个任务独立保存阶段错误；持久化故障有限重试，之后交由原状态恢复。"""
        job = Job(self, record, self.settings)
        try:
            if record["status"] in ("succeeded", "failed"):
                await self._notify(record)
                return
            # 客户端凭据只在任务内存中；服务重启后缺失即不可恢复，明确失败且不改用服务器账号。
            needs_client_config = bool(record["data"]["output"].get("client_config"))
            config = self.client_configs.get(record["task_id"]) if needs_client_config else None
            if needs_client_config and config is None:
                raise CompositionError("client_config_missing", "服务端重启后不再持有该任务的客户端 IMS 凭据，任务不可恢复，请重新提交", record["stage"])
            job.settings = await self.sync(lambda: Settings(**config.model_dump()) if config is not None else Settings())
            if self.settings is None:
                self.settings = job.settings.model_copy(update={key: SecretStr("") for key in ("ims_access_key_id", "ims_access_key_secret", "ims_security_token")})
            await job.run()
        except LostOwnership:
            pass
        except Exception as exc:
            if isinstance(exc, CompositionError):
                error = exc.error
            else:
                error = {"stage": job.record["stage"], "code": "storage_error" if isinstance(exc, SQLAlchemyError) else "stage_error",
                         "message": "任务存储暂不可用，未继续提交" if isinstance(exc, SQLAlchemyError) else "当前阶段处理失败，请检查输入及服务配置"}
            # 只记录类型和本地 ID，供应商异常常带签名 URL、请求正文或凭证。
            logger.error("合成任务 %s 失败：%s / %s", record["task_id"], error["stage"], type(exc).__name__)
            for attempt in range(3):
                try:
                    await job.save("failed", status="failed", error=error, diagnostics=exception_details(exc))
                    break
                except LostOwnership:
                    break
                except Exception:
                    if attempt == 2:
                        logger.error("合成任务 %s 错误暂无法落库，保留原阶段恢复", record["task_id"])
                    else:
                        await asyncio.sleep(self.settings.composition_poll_seconds if self.settings else 2)
        finally:
            try:
                latest = await self.sync(store.get, record["task_id"])
                if latest and latest["status"] in ("succeeded", "failed") and latest["data"].get("notification_status") != "pending":
                    self.client_configs.pop(record["task_id"], None)
            finally:
                self.active.pop(record["task_id"], None)
                self.wake.set()

    async def _notify(self, record: dict) -> None:
        """终态通知失败后最多重试三次；次数和下次时间落库，不回退合成结果。"""
        try:
            claimed = await self.sync(store.notification_status, record, "sending")
            if claimed is None:
                return
            status = "failed"
            attempt = claimed["data"]["notification_attempts"]
            permanent = False
            details = {"attempt": attempt}
            try:
                result = await self.response(claimed, source="notification")
                # 通知使用调用方的四字段协议，查询及持久化终态仍使用 succeeded。
                body = {"taskId": str(result.task_id), "status": "succeed" if result.status == "succeeded" else "failed",
                        "videoUrl": result.result.video_url if result.result else None,
                        "errorMessage": result.error.message if result.error else None}
                await self.log(claimed, "notification_started", input={"url": claimed["data"]["request"]["callbackUrl"],
                                                                      "body": body})
                timeout = self.settings.composition_http_timeout_seconds if self.settings else 30
                async with asyncio.timeout(timeout):
                    client = (public_http.client(timeout) if "segmented" in claimed["data"]
                              else httpx.AsyncClient(timeout=timeout, follow_redirects=False))
                    async with client:
                        async with client.stream("POST", claimed["data"]["request"]["callbackUrl"],
                                                 json=body) as response:
                            details["http_status"] = response.status_code
                            if 200 <= response.status_code < 300:
                                status = "sent"
                            await self.http_log(claimed, "notification", response)
            except Exception as exc:
                # 客户端凭据不落库，重启后重试同样取不到地址；按最终失败处理，不做注定失败的重试。
                permanent = isinstance(exc, ClientConfigMissing)
                details.update(exception_details(exc))
                logger.warning("合成任务 %s 终态通知未送达：%s", record["task_id"], type(exc).__name__)
            if status == "failed" and not permanent and attempt <= len(NOTIFICATION_RETRY_DELAYS):
                status = "pending"
                details["next_at"] = deadline(NOTIFICATION_RETRY_DELAYS[attempt - 1])
            await self.sync(store.notification_status, claimed, status, details)
        except Exception as exc:
            await self.log(record, "notification_storage_failed", **exception_details(exc))
            logger.error("合成任务 %s 终态通知状态暂无法保存：%s", record["task_id"], type(exc).__name__)


class Job:
    """按模式准备素材与文字，共用渲染流程；当前记录随成功事务更新，恢复已保存的快照和句柄。"""

    def __init__(self, runtime: Runtime, record: dict, settings: Settings):
        """持有本次业务快照和配置，不共享数据库 Connection。"""
        self.runtime, self.record, self.settings = runtime, record, settings

    async def save(self, stage: str, **data) -> None:
        """任何下一步副作用都以成功的条件更新为前提。"""
        updated = await self.runtime.sync(store.advance, self.record, stage, **data)
        if updated is None:
            raise LostOwnership
        self.record = updated

    async def _avatar_duration_ms(self, request: CompositionRequest) -> int:
        """画面轨向下取整到毫秒。翻译已探测时组装直接复用，裁尾仍在匹配完成后执行。"""
        if "avatar_probe_ms" in self.record["data"]:
            return self.record["data"]["avatar_probe_ms"]
        seconds = await self.runtime.step(self.record, "material_probe", lambda: media.video_duration(
            request.video_url, self.settings.composition_http_timeout_seconds,
        ), {"video_url": request.video_url})
        return int(seconds * 1000)

    async def _fit_translation(self, item: dict, maximum: int, *, title: str | None = None, rows: int = 1) -> None:
        """检查一条字幕或标题实际注入 textEn 的长度，只在超长时替换译文副本中的英文和关键词。"""
        target = "title" if title is not None else "subtitle"
        validator = Draft202012Validator({"maxLength": maximum})
        for attempt in range(1, TRANSLATION_MAX_ATTEMPTS + 1):
            if title is None:
                previous = item["text_en"]
                display = _subtitle_text(previous, "en")
            else:
                previous = item["title_en"]
                _, lines = remotion.bilingual_title_lines(title, previous, rows)
                display = "\n".join(lines)
            if not display:
                raise RuntimeError("英文译文清理后为空")
            try:
                validator.validate(display)
                return
            except SchemaValidationError:
                await self.runtime.log(self.record, "length_exceeded", step="translation", output={
                    "target": target, "segment_id": item.get("segment_id"), "length": len(display),
                    "max_length": maximum, "attempt": attempt})
            if attempt == TRANSLATION_MAX_ATTEMPTS:
                label = "标题" if title is not None else f"字幕 {item['segment_id']}"
                raise RuntimeError(f"{label}译文精简后仍超过 textEn 上限 {maximum}，实际 {len(display)}")
            retry = {"segments": [item]} if title is None else {"segments": [], "title_keyword": item.get("title_keyword", "")}
            revised = await self.runtime.sync(translate, retry, title=title, text_en_limits={target: maximum},
                                              previous_translation=previous)
            if title is None:
                cue = revised["segments"][0]
                item.update(text_en=cue["text_en"], keyword_en=cue["keyword_en"])
            else:
                item.update(title_en=revised["title_en"], title_keyword_en=revised["title_keyword_en"])

    async def translate_texts(self, result: dict, request: CompositionRequest) -> dict:
        """仅翻译已启用且有实际内容的英文对象；原文已是英文时直接复用并跳过模型调用，失败不降为中文。"""
        enabled = {track["target"] for track in self.record["data"]["template"]["tracks"]
                   if track.get("language") == "en" and track.get("enabled", True) and track["target"] in {"title", "subtitle"}}
        subtitles = "subtitle" in enabled and bool(request.text) and request.composition_mode != "materials_silent"
        title = request.title if "title" in enabled and request.title and request.title.strip() else None
        if not subtitles and title is None:
            await self.runtime.log(self.record, "step_skipped", step="translation", output={"reason": "没有启用且有内容的英文标题或字幕"})
            return result
        result = result.copy()
        if subtitles and _is_english(request.text):
            result["segments"] = [
                {**item, "text_en": item["text"], "keyword_en": item.get("keyword", "")}
                for item in result.get("segments", [])
            ]
            subtitles = False
        if title is not None and _is_english(title):
            result.update(title_en=title, title_keyword_en=result.get("title_keyword", ""))
            title = None
        if not subtitles and title is None:
            await self.runtime.log(self.record, "step_skipped", step="translation", output={"reason": "英文内容无需翻译"})
            return result
        source = result if subtitles else {"segments": [], "title_keyword": result.get("title_keyword", "")}
        bindings = [] if request.overlay_url else remotion.bilingual_placements(
            self.record["data"], subtitles=subtitles, title=title is not None)
        # 提前探测只用于判断字效可见性。avatar_duration_ms 仍专指已完成裁尾的快照。
        probe = {}
        if bindings and request.composition_mode == "standard":
            probe["avatar_probe_ms"] = await self._avatar_duration_ms(request)
        await self.save("translation", segmentation=result, **probe)
        try:
            limits, cue_limits, title_rows = remotion.translation_limits(self.record["data"], bindings, source["segments"])
            options = {"text_en_limits": limits} if limits else {}

            async def translate_checked():
                """保留首轮合并请求，全部单条校验通过后才记录完整翻译结果。"""
                translated = await self.runtime.sync(translate, source, title=title, **options)
                for item in translated["segments"]:
                    if item["segment_id"] in cue_limits:
                        await self._fit_translation(item, cue_limits[item["segment_id"]])
                if "title" in limits:
                    await self._fit_translation(translated, limits["title"], title=title, rows=title_rows)
                return translated

            translated = await self.runtime.step(self.record, "translation", translate_checked,
                                                 {"segmentation": source, "title": title, **options})
        except Exception as exc:
            raise CompositionError("translation_failed", "英文翻译失败，请重试", "translation") from exc
        return {**result, **translated, "segments": translated["segments"] if subtitles else result.get("segments", [])}

    async def run(self) -> None:
        """恢复只读查询和确定性组装；无恢复句柄的成本阶段明确标记中断。"""
        if self.record["status"] in ("succeeded", "failed"):
            return
        stage = self.record["stage"]
        await self.runtime.log(self.record, "execution_started", resumed=stage != "queued")
        if stage in ("asr", "segmentation", "translation"):
            raise CompositionError("interrupted", "任务在不可恢复的本地阶段中断，未重放成本调用", stage)
        if stage in ("queued", "template"):
            if self.record["data"].get("playground"):
                # 入队时已冻结全部准备结果；重启也不得重放模型、ASR 或匹配调用。
                await self.runtime.sync(render_preflight, self.runtime.client_configs.get(self.record["task_id"]))
                await remotion.require_environment(self.record["data"])
                for step in ("asr", "segmentation", "translation", "matching"):
                    await self.runtime.log(self.record, "step_reused", step=step, output={"reason": "操练场复用封存的内容准备结果"})
                await self.save("assembling")
            else:
                await self.prepare()
            if self.record["stage"] == "matching":
                await self.match(submit=True)
        elif stage == "matching":
            await self.match(submit=False)
        if self.record["stage"] == "assembling":
            await self.assemble()
        if self.record["stage"] in ("submitting", "rendering"):
            await self.render()

    async def prepare(self) -> None:
        """模板读取后按模式准备文字和总时长；无声只提标题词，只有标准模式可能匹配。"""
        config = self.runtime.client_configs.get(self.record["task_id"])
        request = CompositionRequest.from_snapshot(self.record["data"]["request"])
        grouped = self.record["data"].get("segmented")
        await self.runtime.sync(preflight, request, config)
        if request.needs_matching and not self.record["data"].get("callback_base_url"):
            raise CompositionError("callback_address_missing", "任务缺少受理时的基础地址，无法生成匹配回调地址", "matching")
        await self.save("template")
        if "template" not in self.record["data"]:
            try:
                template = await self.runtime.step(self.record, "template", lambda: self.runtime.sync(get_template, request.style_id),
                                                   {"style_id": str(request.style_id)})
            except HTTPException as exc:
                raise CompositionError("template_not_found" if exc.status_code == 404 else "template_error", "模板不存在或无法读取", "template") from None
            except Exception:
                raise CompositionError("template_error", "模板读取失败", "template") from None
            if grouped and grouped["material_edit_type"] == 3:
                template = static_template(template)
            # 两份模板一起持久化，后续恢复只读取这一份快照；源码在组装前写入 Remotion 日志。
            await self.runtime.log(self.record, "step_started", step="remotion_snapshot", input={"style_id": str(request.style_id)})
            effects = await remotion.snapshot(template)
            await self.save("template", template=template.model_dump(mode="json", by_alias=True, exclude={"avatar_preview"}), remotion=effects)
            await self.runtime.log(self.record, "step_finished", step="remotion_snapshot",
                                   output={"revision": effects["revision"], "placements": effects["placements"]})
        template = self.record["data"]["template"]
        # 恢复时同样复核：叠加渲染环境缺失要在 ASR 与切片模型产生成本前失败。
        await remotion.require_environment(self.record["data"])
        if request.text and request.composition_mode != "materials_silent" and "max_segment_chars" not in self.record["data"]:
            measurement = {}
            limit = await self.runtime.step(self.record, "subtitle_capacity", lambda: subtitle_capacity.calculate(
                self.record["task_id"], self.record["data"], diagnostics=measurement),
                {"template": template, "output": self.record["data"]["output"]})
            await self.runtime.log(self.record, "measurement", step="subtitle_capacity", output=measurement)
            await self.save("template", max_segment_chars=limit)
        elif "max_segment_chars" in self.record["data"]:
            await self.runtime.log(self.record, "step_reused", step="subtitle_capacity", output={
                "reason": "复用任务已保存的字幕容量阈值", "max_segment_chars": self.record["data"]["max_segment_chars"],
            })
        if request.composition_mode == "materials_silent":
            prepared = dict(template=template,
                            duration_ms=request.process_rules.video_duration * 1000)
            if request.title and request.title.strip():
                await self.save("segmentation", **prepared)
                segment_input = {"title": request.title}
                prepared["segmentation"] = await self.runtime.step(self.record, "segmentation", lambda: self.runtime.sync(segment, segment_input), segment_input)
            if "segmentation" in prepared:
                prepared["segmentation"] = await self.translate_texts(prepared["segmentation"], request)
            await self.save("assembling", **prepared)
            return
        if grouped:
            data = self.record["data"]
            if "narration" not in data:
                plan = await self.runtime.step(self.record, "material_probe", lambda: plan_groups(
                    grouped["groups"], self.settings.composition_http_timeout_seconds, data["output"]["fps"],
                ), {"groups": grouped["groups"]})
                await self.save("template", request={**data["request"], "materials": plan["materials"]},
                                material_durations=plan["material_durations"], narration=plan["narration"],
                                material_fills=plan["material_fills"])
            durations = [item["duration_ms"] for item in self.record["data"]["narration"]]
            duration_ms = sum(durations)
            timing = {"shot_durations_ms": durations}
            if grouped["key_words"]:
                timing["shot_keywords"] = grouped["key_words"]
            await self.runtime.log(self.record, "step_skipped", step="asr", output={"reason": "使用分段口播与时长"})
        else:
            await self.save("asr")
            from ..asr import transcribe

            asr_result = await self.runtime.step(self.record, "asr",
                lambda: transcribe(request.audio_url, wait_seconds=self.settings.composition_asr_wait_seconds), {"audio_url": request.audio_url})
            timing = {"asr_result": asr_result}
            duration_ms = asr_result.get("properties", {}).get("original_duration_in_milliseconds")
            if type(duration_ms) is not int or duration_ms <= 0:
                raise CompositionError("audio_duration_missing", "ASR 结果缺少有效的实际音频总时长", "asr")
        segmented, segments = {"segments": []}, []
        if request.text:
            await self.save("segmentation", duration_ms=duration_ms)
            segment_input = {"title": request.title, "script": request.text, **timing}
            segment_input["max_segment_chars"] = self.record["data"]["max_segment_chars"]
            segmented = await self.runtime.step(self.record, "segmentation", lambda: self.runtime.sync(segment, segment_input), segment_input)
            segments = TypeAdapter(list[Segment]).validate_python(segmented["segments"])
            validate_segments(segments, duration_ms)
        elif request.title and request.title.strip():
            await self.save("segmentation", duration_ms=duration_ms)
            segment_input = {"title": request.title}
            segmented = await self.runtime.step(self.record, "segmentation", lambda: self.runtime.sync(segment, segment_input), segment_input)
        segmented = await self.translate_texts(segmented, request)
        if not request.needs_matching:
            await self.runtime.log(self.record, "step_skipped", step="matching", output={"reason": "本模式或请求未启用素材匹配"})
            prepared = {"duration_ms": duration_ms}
            if request.text or (request.title and request.title.strip()):
                prepared["segmentation"] = segmented
            if request.composition_mode == "standard":
                prepared["matches"] = [MatchedSegment.model_validate(item.model_dump()).model_dump(mode="json") for item in segments]
            await self.save("assembling", **prepared)
            return
        # 仅为匹配补充文件总秒数，不舍入、不替换合成的 ASR 时钟；探测失败仍提交匹配。
        audio_duration = None
        try:
            probe = await media.ffprobe_json(request.audio_url, self.settings.composition_http_timeout_seconds,
                                             "-show_entries", "format=duration")
            audio_duration = TypeAdapter(PositiveSeconds).validate_python(probe["format"]["duration"])
        except (OSError, TimeoutError, ValueError, KeyError, TypeError) as exc:
            await self.runtime.log(self.record, "audio_duration_omitted", step="matching", output={
                "audio_duration_sent": False,
                "reason": "音频时长探测失败，segment_match 未传 audio_duration",
                **exception_details(exc),
            })
        token = secrets.token_urlsafe(32)
        callback_url = f"{self.record['data']['callback_base_url']}/api/v1/video-compositions/{self.record['task_id']}/segment-match-callback?token={token}"
        await self.save("matching", segmentation=segmented, match_callback_token=token,
                        match_request=payload(self.record["task_id"], request, segments, callback_url, audio_duration=audio_duration),
                        match_deadline=deadline(self.settings.composition_match_wait_seconds))

    async def match(self, *, submit: bool) -> None:
        """只提交一次并等待已落库回调；沿用原截止时间，超时持久化标记后只补查一次。"""
        data = self.record["data"]
        async def received(response):
            """匹配 HTTP 完整结果含未命中原因，在 Pydantic 精简字段前记录。"""
            await self.runtime.http_log(self.record, "matching", response)

        async with httpx.AsyncClient(timeout=self.settings.composition_http_timeout_seconds, follow_redirects=False,
                                     event_hooks={"response": [received]}) as client:
            matching = Matching(client, self.settings)
            if submit:
                remaining(data["match_deadline"], "matching")
                try:
                    upstream_id, url = await self.runtime.step(self.record, "match_submit",
                        lambda: matching.submit(data["match_request"]), data["match_request"])
                except CompositionError as exc:
                    if exc.error["code"] != "matching_submission_unknown":
                        raise
                    # 响应丢失时仍允许有效回调确认受理，绝不重发 POST。
                else:
                    await self.save("matching", match_id=upstream_id, match_url=url)
            while True:
                current = await self.runtime.sync(store.get, self.record["task_id"])
                if current is None:
                    raise LostOwnership
                self.record = current
                if current["stage"] != "matching":
                    return
                data = current["data"]
                wait = (datetime.fromisoformat(data["match_deadline"]) - datetime.now(UTC)).total_seconds()
                if wait <= 0:
                    break
                await asyncio.sleep(min(self.settings.composition_poll_seconds, wait))
            if "match_id" not in data:
                raise CompositionError("matching_submission_unknown", "匹配受理结果未知，未自动重复提交", "matching")
            if data.get("match_query_started"):
                raise CompositionError("matching_query_unknown", "单次补查已开始但未保存结果，未重复查询", "matching")
            await self.save("matching", match_query_started=True)
            result = await self.runtime.step(self.record, "match_query",
                lambda: matching.query_once(data["match_id"], data["match_url"]), {"task_id": data["match_id"], "url": data["match_url"]})
            try:
                matches = validated_matches(data["segmentation"]["segments"], result)
            except (ValueError, KeyError, TypeError):
                raise CompositionError("matching_contract_error", "匹配结果缺少合法片段或与输入切片不一致", "matching") from None
            await self.save("assembling", matches=matches)

    async def assemble(self) -> None:
        """按画面轨时长裁剪合成快照，提交前持久化完整请求、稳定 ClientToken 和总截止时间。"""
        data = self.record["data"]
        request = CompositionRequest.from_snapshot(data["request"])
        # 明确恢复时复用的结果，不伪装为重新执行了一次媒体操作。
        for key, step in (("avatar_duration_ms", "duration_trim"),
                          ("material_durations", "material_probe"), ("frame_mask_url", "frame_mask_upload"),
                          ("avatar_opening", "avatar_opening"), ("split_assets", "split_screen"),
                          ("remotion_result", "client_overlay" if request.overlay_url else "remotion_render")):
            if key in data:
                await self.runtime.log(self.record, "step_reused", step=step, output={"reason": "复用任务已保存的结果", "result": data[key]})
        # 原始 ASR、切片和匹配回执保留在执行日志；只裁合成快照，不重跑内容准备。
        # 已渲染叠加的历史任务及操练场封存样本沿用原快照，避免恢复时改变时钟。
        if request.composition_mode == "standard" and not data.get("playground") and "remotion_result" not in data and "avatar_duration_ms" not in data:
            avatar_duration_ms = await self._avatar_duration_ms(request)
            await self.runtime.log(self.record, "step_started", step="duration_trim", input={
                "audio_duration_ms": data["duration_ms"], "video_duration_ms": avatar_duration_ms,
                "segmentation": data.get("segmentation"), "matches": data.get("matches", []),
            })
            prepared = {"avatar_duration_ms": avatar_duration_ms}
            if avatar_duration_ms < data["duration_ms"]:
                end = avatar_duration_ms / 1000
                segmented = deepcopy(data.get("segmentation", {"segments": []}))
                segments = [item for item in segmented["segments"] if item["start_time"] < end]
                for item in segments:
                    item["end_time"] = min(item["end_time"], end)
                    if item.get("subtitle_parts"):
                        item["subtitle_parts"] = [part for part in item["subtitle_parts"] if part["start_time"] < end]
                        item["subtitle_parts"][-1]["end_time"] = item["end_time"]
                segmented["segments"] = segments
                matches = [{**item, "end_time": min(item["end_time"], end)}
                           for item in data.get("matches", []) if item["start_time"] < end]
                prepared.update(duration_ms=avatar_duration_ms, segmentation=segmented, matches=matches)
            await self.runtime.log(self.record, "step_finished", step="duration_trim", output={
                "duration_ms": min(data["duration_ms"], avatar_duration_ms),
                "reason": "采用音频与视频轨时长的较小值", **prepared,
            })
            await self.save("assembling", **prepared)
            data = self.record["data"]
        # 上传成功但 URL 尚未落库时若进程中断，恢复会按固定任务 key 幂等覆盖同一份蒙版。
        # 允许重复上传这张小 PNG；URL 已落库时直接复用。
        if data["template"].get("frame_mask") and "frame_mask_url" not in data:
            mask_details = {}
            mask_url = await self.runtime.step(self.record, "frame_mask_upload", lambda: self.runtime.sync(
                upload_mask, data["template"]["frame_mask"], data["output"]["width"], data["output"]["height"],
                self.record["task_id"], ZosSettings(), self.settings.composition_http_timeout_seconds, zos.object_prefix(data),
                diagnostics=mask_details,
            ), {"frame_mask": data["template"]["frame_mask"], "width": data["output"]["width"], "height": data["output"]["height"]})
            await self.runtime.log(self.record, "prepared", step="frame_mask_upload", output=mask_details)
            await self.save("assembling", frame_mask_url=mask_url)
            data = self.record["data"]
        elif not data["template"].get("frame_mask"):
            await self.runtime.log(self.record, "step_skipped", step="frame_mask_upload", output={"reason": "模板没有上下蒙版配置"})
        if request.composition_mode != "standard" and "material_durations" not in data:
            durations = await self.runtime.step(self.record, "material_probe", lambda: media.material_durations(
                request.materials, data["duration_ms"] / 1000, self.settings.composition_http_timeout_seconds,
                extend_last_image=request.composition_mode == "materials_voice" or request.overlay_url is not None,
                shot_durations=request.process_rules.shot_durations,
            ), {"materials": data["request"]["materials"], "duration_ms": data["duration_ms"]})
            await self.save("assembling", material_durations=durations)
            data = self.record["data"]
        inputs = dict(request=data["request"], template=data["template"], transition_seed=self.record["task_id"], segments=data.get("segmentation", {}).get("segments", []),
                      frame_mask_url=data.get("frame_mask_url"),
                      use_keyword_transitions=data.get("keyword_transitions", False),
                      use_transition_spacing=data.get("transition_spacing", False),
                      remotion_assets=(data.get("remotion") or {}).get("assets", {}),
                      title_keyword=data.get("segmentation", {}).get("title_keyword", ""),
                      title_en=data.get("segmentation", {}).get("title_en"),
                      title_keyword_en=data.get("segmentation", {}).get("title_keyword_en", ""),
                      matches=data.get("matches", []), duration_ms=data["duration_ms"],
                      **{key: data["output"][key] for key in ("width", "height", "fps")})
        if request.composition_mode != "standard":
            inputs["material_durations"] = data["material_durations"]
        if request.composition_mode == "segmented":
            inputs["narration"] = data["narration"]
            inputs["material_fills"] = data.get("material_fills", [])
        layout = data["template"].get("split_screen") or {}
        avatar_effects = data["template"].get("avatar_effects") or {}
        if request.composition_mode == "standard" and (avatar_effects.get("openingEnabled") or avatar.circle_intervals(data)):
            if "avatar_opening" not in data:
                opening = await self.runtime.step(self.record, "avatar_opening", lambda: avatar.prepare(
                    self.record["task_id"], data, self.settings.composition_http_timeout_seconds), {
                        "videoUrl": request.video_url, "avatar_effects": avatar_effects,
                        "duration_ms": data["duration_ms"], "fps": data["output"]["fps"],
                    })
                await self.save("assembling", avatar_opening=opening)
                data = self.record["data"]
            inputs["avatar_opening"] = data["avatar_opening"]
        else:
            await self.runtime.log(self.record, "step_skipped", step="avatar_opening", output={"reason": "当前模式、圆形蒙版或圆形同屏无需人脸定位"})
        if request.composition_mode == "standard" and layout.get("enabled"):
            if layout.get("layout") != "circle" and avatar_effects.get("removeBackground") and visible_split_intervals(
                material_intervals(data.get("matches", []), data["duration_ms"] / 1000).values(), data.get("avatar_opening"),
                duration=data["duration_ms"] / 1000, fps=data["output"]["fps"],
            ) and data["output"]["region_id"] not in ("cn-beijing", "cn-shanghai", "cn-hangzhou"):
                raise CompositionError("avatar_matting_region_unsupported", "数字人抠像仅支持 IMS 北京、上海、杭州地域", "assembling")
            if "split_assets" not in data:
                assets = await self.runtime.step(self.record, "split_screen", lambda: split_screen.prepare(
                    self.record["task_id"], data, self.settings.composition_http_timeout_seconds), {
                        "videoUrl": request.video_url, "matches": data.get("matches", []), "split_screen": layout,
                        "avatar_effects": avatar_effects, "avatar_opening": data.get("avatar_opening"), "output": data["output"],
                    })
                await self.save("assembling", split_assets=assets)
                data = self.record["data"]
            inputs["split_assets"] = data["split_assets"]
        else:
            await self.runtime.log(self.record, "step_skipped", step="split_screen", output={"reason": "当前模式或模板未启用同屏"})
        if inputs["remotion_assets"]:
            await self.runtime.log(self.record, "sources_ready", step="remotion_render", input={
                "sources": {asset["code_sha256"]: asset["tsx_code"] for asset in inputs["remotion_assets"].values()},
            })
        await self.runtime.log(self.record, "step_started", step="assembling", input={**inputs,
            "remotion_assets": {asset_id: {key: value for key, value in asset.items() if key != "tsx_code"}
                                for asset_id, asset in inputs["remotion_assets"].items()}})
        try:
            timeline, warnings = build_timeline(**inputs)
        except Exception as exc:
            await self.runtime.log(self.record, "step_failed", step="assembling", **exception_details(exc))
            raise
        await self.runtime.log(self.record, "timeline_built", step="assembling", output={"timeline": timeline, "warnings": warnings})
        if "remotion_result" not in data:
            if request.overlay_url:
                result = await self.runtime.step(
                    self.record, "client_overlay",
                    lambda: client_overlay.prepare(
                        self.record["task_id"], data, self.settings.composition_http_timeout_seconds,
                        log=partial(self.runtime.log, self.record),
                    ),
                    {"overlay_url": request.overlay_url, "duration_ms": data["duration_ms"], "output": data["output"]},
                )
            else:
                result = await self.runtime.step(self.record, "remotion_render",
                    lambda: remotion.render(self.record["task_id"], data, self.settings.composition_http_timeout_seconds, timeline=timeline,
                                            log=partial(self.runtime.log, self.record)),
                    {"duration_ms": data["duration_ms"], "output": data["output"], "request": data["request"],
                     "placements": data.get("remotion", {}).get("placements", []), "segmentation": data.get("segmentation"), "timeline": timeline})
            await self.save("assembling", remotion_result=result)
            data = self.record["data"]
        remotion.append_track(timeline, data["remotion_result"], data["output"])
        await self.runtime.log(self.record, "step_finished", step="assembling", output={"timeline": timeline, "warnings": warnings})
        async with asyncio.timeout(self.settings.composition_http_timeout_seconds):
            storage_location = await self.runtime.step(self.record, "ims_storage",
                lambda: ims.IMS(self.settings, region_id=data["output"]["region_id"]).storage_location(), {"region_id": data["output"]["region_id"]})
        await self.save("submitting", timeline=timeline, timeline_warnings=warnings,
                        ims_request=ims.submission(self.record["task_id"], timeline, data["output"], storage_location),
                        ims_deadline=deadline(self.settings.composition_render_wait_seconds), submit_attempts=0)

    async def render(self) -> None:
        """IMS 原生异步提交与有界查询；重启和短暂故障均不更换已持久化的 token/payload。"""
        provider = ims.IMS(self.settings, region_id=self.record["data"]["output"]["region_id"])
        while self.record["stage"] == "submitting":
            data = self.record["data"]
            budget = remaining(data["ims_deadline"], "submitting")
            attempts = data["submit_attempts"]
            if attempts >= 2:
                raise CompositionError("ims_submission_unknown", "IMS 受理结果未知，已停止重试；云端任务可能仍在执行", "submitting")
            await self.save("submitting", submit_attempts=attempts + 1)
            try:
                async with asyncio.timeout(min(budget, self.settings.composition_http_timeout_seconds)):
                    response = await self.runtime.step(self.record, "ims_submit", lambda: provider.submit(data["ims_request"]), data["ims_request"])
                job_id = response["JobId"]
                if not isinstance(job_id, str) or not job_id:
                    raise ValueError("IMS 缺少 JobId")
            except Exception as exc:
                status = getattr(exc, "status_code", None)
                if isinstance(status, int) and 400 <= status < 500 and status != 429:
                    raise CompositionError("ims_rejected", f"IMS 拒绝合成请求（HTTP {status}）", "submitting") from None
                await asyncio.sleep(min(self.settings.composition_poll_seconds, remaining(data["ims_deadline"], "submitting")))
                continue
            await self.save("rendering", ims_job_id=job_id)

        data = self.record["data"]
        if data.get("result"):
            await self.wait_for_result(provider)
            return
        failures = 0
        while self.record["stage"] == "rendering":
            budget = remaining(data["ims_deadline"], "rendering")
            try:
                async with asyncio.timeout(min(budget, self.settings.composition_http_timeout_seconds)):
                    response = await self.runtime.step(self.record, "ims_query", lambda: provider.get(data["ims_job_id"]), {"job_id": data["ims_job_id"]})
            except Exception as exc:
                status = getattr(exc, "status_code", None)
                if isinstance(status, int) and 400 <= status < 500 and status != 429:
                    raise CompositionError("ims_query_error", f"IMS 查询失败（HTTP {status}）", "rendering") from None
                failures += 1
                remaining(data["ims_deadline"], "rendering")
                if failures >= 3:
                    raise CompositionError("ims_unavailable", "无法确认 IMS 结果，云端任务可能仍在执行", "rendering") from None
            else:
                failures = 0
                job = response["MediaProducingJob"]
                if job.get("JobId") != data["ims_job_id"]:
                    raise CompositionError("ims_contract_error", "IMS 查询任务身份不符", "rendering")
                if job["Status"] == "Success":
                    media_id = job.get("MediaId")
                    if not isinstance(media_id, str) or not media_id:
                        raise CompositionError("ims_contract_error", "IMS 成功结果缺少成片媒资 ID", "rendering")
                    duration = TypeAdapter(PositiveSeconds).validate_python(job["Duration"])
                    # 先保存云端结果供重启恢复；拿到播放地址之前仍处于 processing。
                    await self.save("rendering", result={"mediaId": media_id, "durationSeconds": duration})
                    await self.wait_for_result(provider)
                    return
                if job["Status"] == "Failed":
                    raise CompositionError("ims_failed", "IMS 合成任务失败，请核对媒体可读性和时间线配置", "rendering")
                if job["Status"] not in ("Init", "Queuing", "Processing"):
                    raise CompositionError("ims_contract_error", "IMS 返回未知状态", "rendering")
            await asyncio.sleep(min(self.settings.composition_poll_seconds, remaining(data["ims_deadline"], "rendering")))

    async def wait_for_result(self, provider: ims.IMS) -> None:
        """在原渲染期限内转存视频和封面；恢复不重提渲染，成功后才通知。"""
        data = self.record["data"]
        # 一旦进入 ZOS 转存，重取 IMS 地址只是转存重试的一部分，超时仍归因于 ZOS。
        last_stage = "playback"
        while True:
            try:
                budget = remaining(data["ims_deadline"], "playback")
            except CompositionError:
                if last_stage == "zos_upload":
                    raise CompositionError("zos_upload_timeout", "云端渲染已完成，但成片或封面转存 ZOS 持续失败", "zos_upload") from None
                raise CompositionError("playback_timeout", "云端渲染已完成，但等待成片地址超时", "playback") from None
            try:
                async with asyncio.timeout(min(budget, self.settings.composition_http_timeout_seconds)):
                    url = await self.runtime.step(self.record, "playback", lambda: provider.result_url(data["result"]["mediaId"]),
                                                  {"media_id": data["result"]["mediaId"], "source": "completion"})
                last_stage = "zos_upload"
                key, public_url = await self.runtime.step(
                    self.record, "zos_upload",
                    lambda: self.runtime.sync(zos.copy_video, url, self.record["task_id"], ZosSettings(),
                                              self.settings.composition_http_timeout_seconds,
                                              log=partial(store.add_log, self.record),
                                              **({"prefix": zos.object_prefix(data)} if data.get("playground") else {})),
                    {"media_id": data["result"]["mediaId"], "aliyun_video_url": url},
                )
            except Exception:
                await asyncio.sleep(min(self.settings.composition_poll_seconds, budget))
                continue
            await self.save("completed", status="succeeded", result={**data["result"], "videoUrl": public_url},
                            zos_object_key=key)
            return
