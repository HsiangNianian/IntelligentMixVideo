"""任务日志入队归类、脱敏、保存与按模块查询；详细错误独立保存，调度错误保留最近一次诊断。"""

import hashlib
import json
import logging
import shutil
import traceback
from collections import Counter
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path
from queue import Queue
from threading import Lock, Thread

from pydantic import ValidationError
from pymysql.constants import CR, ER
from pymysql.err import MySQLError
from sqlalchemy.exc import DBAPIError, SQLAlchemyError

from ..log_sanitization import sanitize
from .errors import CompositionError

# 使用驱动自带的固定错误名称解释原生错误码，避免记录可能包含 SQL 或业务值的驱动正文。
MYSQL_ERROR_NAMES = {code: name for module in (ER, CR) for name, code in vars(module).items()
                     if name.isupper() and isinstance(code, int) and not name.endswith(("_FIRST", "_LAST"))}


def exception_details(exc: Exception) -> dict:
    """保留有限异常链、错误码、完整调用位置及已写入的详细日志路径；不含源码/局部变量。"""
    chain, seen, private_source = [], set(), False
    details = {"exceptions": chain}
    while exc is not None and id(exc) not in seen and len(chain) < 5:
        seen.add(id(exc))
        if path := getattr(exc, "detail_log_path", None):
            details["detail_log_path"] = path
        item = {"type": type(exc).__name__, "frames": [
            {"file": frame.filename, "line": frame.lineno, "function": frame.name}
            for frame in traceback.extract_tb(exc.__traceback__)
        ]}
        # Remotion 错误之下的根因文本可能带资产源码或完整业务参数：只保留类型、位置与错误码，全文在私有诊断中。
        if isinstance(exc, ValidationError) and not private_source:
            item["validation"] = exc.errors(include_input=False, include_context=False, include_url=False)
        elif not isinstance(exc, (SQLAlchemyError, ValidationError)) and not private_source:
            item["message"] = sanitize(str(exc)[:4000])
        if not private_source and (keyword_response := getattr(exc, "keyword_response", None)):
            item["keyword_response"] = keyword_response
        if isinstance(exc, DBAPIError) and isinstance(exc.orig, MySQLError):
            args = exc.orig.args
            if args and isinstance(args[0], int):
                item.update(mysql_errno=args[0], connection_invalidated=exc.connection_invalidated,
                            message=f"MySQL {args[0]}: {MYSQL_ERROR_NAMES.get(args[0], 'UNKNOWN_ERROR')}")
            cause = getattr(exc.orig, "original_exception", None) or exc.orig.__cause__ or exc.orig.__context__
            if isinstance(cause, OSError):
                item["driver_cause"] = {"type": type(cause).__name__, **{
                    key: value for key in ("errno", "verify_code") if isinstance(value := getattr(cause, key, None), int)
                }}
        for key in ("code", "status_code", "request_id"):
            value = getattr(exc, key, None)
            if isinstance(value, (str, int)):
                item[key] = value
        chain.append(item)
        private_source = private_source or isinstance(exc, CompositionError) and exc.error["code"].startswith("remotion_")
        # SQL 异常链可能含原始语句和参数，不递归记录数据库驱动异常。
        exc = None if isinstance(exc, SQLAlchemyError) else exc.__cause__ or exc.__context__
    return sanitize(details)


# 合成模块的数据库字段和人读日志统一为北京时间；云端截止时间仍使用带时区的原值。
BEIJING = timezone(timedelta(hours=8))


def display_time(value: datetime) -> str:
    """无时区时间视作北京时间；统一显示北京时间并显式标注偏移。"""
    return value.replace(tzinfo=value.tzinfo or BEIJING).astimezone(BEIJING).isoformat(sep=" ", timespec="microseconds")


def event_group(event: str, stage: str, details: dict) -> str:
    """按业务事件确定所属阶段；供模块输入输出与执行记录共用。"""
    group = details.get("step") or stage
    if event == "submitted":
        group = "submission"
    elif event.startswith("notification_"):
        group = "notification"
    elif event.startswith("response_"):
        group = "notification" if details.get("source") == "notification" else "response"
    elif event.startswith("playback_"):
        group = "playback"
    elif event.startswith("match_callback_"):
        group = "matching"
    elif event == "task_finished" and details.get("error"):
        group = details["error"].get("stage", stage)
        if group == "assembling" and details["error"].get("code", "").startswith(("remotion_", "overlay_")):
            group = "remotion_render"
    return group


def error_message(details: dict) -> str:
    """合并已有异常、业务错误和拒绝原因，不把输入输出放入错误摘要。"""
    reasons = [item.get("message") for item in details.get("exceptions", []) if item.get("message")]
    if details.get("error"):
        reasons.insert(0, details["error"].get("message"))
    if details.get("reason"):
        reasons.append(details["reason"])
    return "；".join(str(reason) for reason in reasons if reason) or "原调用未提供错误正文，请查看详情中的状态码或异常链"


# 模块只决定新事件归属；历史记录留在原文件，未执行的模块保留四个空数组。
MODULES = ("request", "template", "asr", "segmentation", "matching", "timeline", "remotion", "ims", "zos")
GROUPS = {
    "template": "template", "remotion_snapshot": "template", "subtitle_capacity": "template", "frame_mask_upload": "timeline",
    "asr": "asr", "segmentation": "segmentation", "translation": "segmentation",
    "matching": "matching", "match_submit": "matching", "match_query": "matching",
    "assembling": "timeline", "material_probe": "timeline", "duration_trim": "timeline", "split_screen": "timeline", "avatar_opening": "timeline",
    "remotion_render": "remotion", "remotion_plan": "remotion", "remotion_text_fit": "remotion", "remotion_video": "remotion", "remotion_upload": "remotion",
    "client_overlay": "remotion", "client_overlay_download": "remotion", "client_overlay_remux": "remotion",
    "ims_storage": "ims", "submitting": "ims", "ims_submit": "ims", "rendering": "ims", "ims_query": "ims", "playback": "ims",
    "zos_upload": "zos", "zos_download": "zos", "zos_cover": "zos", "zos_publish": "zos",
}


def expand_columns(columns: dict) -> dict:
    """展开正文中的 $log_ref，兼容历史跨模块引用；返回副本供追加、排序和校验。"""
    def expand(value):
        """引用只读取同任务模块；普通业务 $ref 不作日志引用处理。"""
        if isinstance(value, dict):
            if set(value) == {"$log_ref"}:
                target = columns
                for part in value["$log_ref"].removeprefix("#/").split("/"):
                    key = part.replace("~1", "/").replace("~0", "~")
                    target = target[int(key)] if isinstance(target, list) else target[key]
                return expand(target)
            return {key: expand(child) for key, child in value.items()}
        if isinstance(value, list):
            return [expand(child) for child in value]
        return value

    return {name: expand(columns[name]) for name in MODULES}


def compact_columns(columns: dict) -> dict:
    """仅同模块同字段内复用正文，包括单条记录内的重复；时间、动作和状态不合并。"""
    columns = expand_columns(columns)
    for section in columns.values():
        for items in section.values():
            items.sort(key=lambda item: item["time"] or "")

    def compact(value, path):
        """先匹配完整对象，再处理子项；索引只指向仍保留的节点，避免悬空引用。"""
        if not isinstance(value, (dict, list, str)):
            return value
        encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        if encoded in seen:
            reference = {"$log_ref": seen[encoded]}
            if len(json.dumps(reference, ensure_ascii=False, separators=(",", ":"))) < len(encoded):
                return reference
        else:
            seen[encoded] = path
        if isinstance(value, list):
            return [compact(child, f"{path}/{index}") for index, child in enumerate(value)]
        if isinstance(value, str):
            return value
        return {key: compact(child, f"{path}/{key.replace('~', '~0').replace('/', '~1')}") for key, child in value.items()}

    # 每个字段各自保留原文；执行记录只有元数据，错误记录只压缩 error 正文。
    for name, section in columns.items():
        for direction, key in (("input", "data"), ("output", "data"), ("error_log", "error")):
            seen = {}
            for index, item in enumerate(section[direction]):
                item[key] = compact(item[key], f"#/{name}/{direction}/{index}/{key}")
    return columns


def put_data(columns: dict, group: str, direction: str, time, action: str, data, *, fallback=False) -> None:
    """写入模块输入输出；提交参数补录最终时间线，快照只补缺。"""
    if group == "ims_submit" and direction == "input":
        data = sanitize(data)
        if "timeline" in data:
            put_data(columns, "timeline", "output", time, action, data["timeline"], fallback=True)
    module = GROUPS.get(group, group if group in MODULES else "request")
    items = columns[module][direction]
    if not fallback or not any(item["data"] == data for item in items):
        items.append({"time": time, "action": action, "data": data})


def put_snapshots(columns: dict, time, action: str, payload: dict) -> None:
    """只补录事件已保存的模块快照，不替代实际调用的输入输出。"""
    for key, group, direction in (("template", "template", "output"), ("segmentation", "segmentation", "output"),
                                  ("match_request", "matching", "input"), ("matches", "matching", "output"),
                                  ("zos_object_key", "zos", "output")):
        if key in payload:
            put_data(columns, group, direction, time, f"{action}.{key}", payload[key], fallback=True)
    if "result" in payload:
        # 转存成功才有对象键；云端刚完成和历史未转存任务的结果均属于 IMS。
        put_data(columns, "zos" if payload.get("zos_object_key") else "ims", "output",
                 time, f"{action}.result", payload["result"], fallback=True)
    if "ims_request" in payload:
        put_data(columns, "ims_submit", "input", time, action, payload["ims_request"], fallback=True)


def add_event(previous: dict | None, event: str, record: dict, details: dict, time, *, folder: Path | None = None) -> dict:
    """新事件写入唯一模块；错误详情保存成功才缩成摘要，否则保留完整脱敏诊断。"""
    columns = expand_columns(previous) if previous else {
        name: {key: [] for key in ("input", "output", "execute_log", "error_log")} for name in MODULES
    }
    if details.get("step") == "playback" and isinstance(details.get("output"), str):
        details = {**details, "output": {"aliyun_video_url": details["output"]}}
    if details.get("step") == "zos_upload" and isinstance(details.get("output"), (tuple, list)):
        details = {**details, "output": dict(zip(("zos_object_key", "zos_video_url"), details["output"]))}
    details = sanitize(details)
    group, time = event_group(event, record["stage"], details), display_time(time)
    action = f"{group}.{event}"
    for direction in ("input", "output"):
        if direction in details:
            put_data(columns, group, direction, time, action, details[direction])
    if event == "response_ready" and (result := details.get("output", {}).get("result")):
        put_data(columns, details["result_module"], "output", time, action, result, fallback=True)
    payload = {key: value for key, value in details.items() if key not in ("input", "output")}
    failed = event == "notification_pending" or event.endswith(("_failed", "_rejected", "_cancelled")) or (event == "task_finished" and record["status"] == "failed")
    entry = {"time": time, "action": action, "status": record["status"]}
    if failed:
        entry["error"] = {**payload, "message": error_message(details)}
        if path := details.get("diagnostics", {}).get("detail_log_path"):
            entry["error"]["detail_log_path"] = path
        if folder is not None:
            write_error_detail(entry, folder)
        if entry["error"].get("detail_log_path"):
            error = details.get("error") or details
            if error.get("code") is None:
                error = {**error, "code": next((item["code"] for item in details.get("exceptions", []) if "code" in item), None)}
            entry["error"] = {"message": entry["error"]["message"][:500], **{
                key: value for key in ("code", "detail_log_path")
                if (value := entry["error"].get(key) or error.get(key)) is not None
            }}
    columns[GROUPS.get(group, group if group in MODULES else "request")]["error_log" if failed else "execute_log"].append(entry)
    put_snapshots(columns, time, action, payload)
    return compact_columns(columns)


def write_atomic(path: Path, content: str) -> None:
    """同目录临时文件完整写入后替换；失败不覆盖正式文件，进程退出残留由恢复处理。"""
    temporary = path.with_suffix(".tmp")
    try:
        temporary.write_text(content, encoding="utf-8")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def write_diagnostic(folder: Path, content: str, prefix: str = "") -> Path:
    """按正文指纹保存诊断；只复用内容一致的文件，残缺或损坏副本原子重写。"""
    encoded = content.encode("utf-8")
    path = folder / f"{prefix}{hashlib.sha256(encoded).hexdigest()}.log"
    if not path.exists() or path.read_bytes() != encoded:
        write_atomic(path, content)
    return path


def write_error_detail(entry: dict, folder: Path) -> None:
    """按诊断正文复用同任务错误文件；不同诊断分别保存，时间和动作留在事件中。"""
    if entry["error"].get("detail_log_path"):
        return
    try:
        directory = folder / "errors"
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        detail = {key: value for key, value in entry["error"].items() if key != "step"}
        content = json.dumps({"error": detail}, ensure_ascii=False, sort_keys=True, indent=2)
        path = write_diagnostic(directory, content)
    except OSError as exc:
        logging.getLogger(__name__).error("合成任务 %s 详细错误日志保存失败：%s", folder.name, type(exc).__name__)
    else:
        entry["error"]["detail_log_path"] = path.relative_to(folder).as_posix()


# 路径固定相对于 server/ 项目目录，与启动工作目录无关；只支持现有单进程调度。
LOG_ROOT = Path(__file__).resolve().parents[3] / ".log"
MAX_BYTES = 50 * 1024 * 1024
LOG_LOCK = Lock()
# 队列满时提交线程等待空位，避免无限占用内存或丢日志；正常入队不等待磁盘。
LOG_QUEUE = Queue(maxsize=128)
PENDING = Counter()
WRITER_LOCK = Lock()
_writer: Thread | None = None


def log_dispatch_error(exc: Exception) -> None:
    """在线程中输出安全诊断并原子覆盖最近一次调度错误；写盘失败不打断调度重试。"""
    entry = {"time": display_time(datetime.now(BEIJING)), "action": "dispatch_failed", "status": "failed", "error": exception_details(exc)}
    content = json.dumps(entry, ensure_ascii=False)
    logger = logging.getLogger(__name__)
    logger.error("合成调度暂不可用：%s", content)
    try:
        with LOG_LOCK:
            path = LOG_ROOT / "video_composition" / "dispatch-error.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            temporary = path.with_suffix(".tmp")
            temporary.write_text(content, encoding="utf-8")
            temporary.replace(path)
    except OSError as write_error:
        logger.error("合成调度诊断写入失败：%s", type(write_error).__name__)


def enqueue_log(record: dict, event: str, details: dict, finished_tasks) -> None:
    """固定事件时间和独立输入输出快照；工作线程按入队顺序写入，不复制整个业务任务。"""
    global _writer
    time = datetime.now(BEIJING)
    snapshot = {key: record[key] for key in ("task_id", "stage", "status")}
    item = (snapshot, event, deepcopy(details), finished_tasks, time)
    with WRITER_LOCK:
        if _writer is None:
            _writer = Thread(target=_consume_logs, name="composition-logs", daemon=True)
            _writer.start()
        PENDING[record["task_id"]] += 1
    LOG_QUEUE.put(item)


def _consume_logs() -> None:
    """消费至退出标记；单条失败只报告异常，继续处理后续日志并释放队列计数。"""
    while True:
        item = LOG_QUEUE.get()
        try:
            if item is None:
                return
            record, event, details, finished_tasks, time = item
            with WRITER_LOCK:
                PENDING[record["task_id"]] -= 1
                if not PENDING[record["task_id"]]:
                    del PENDING[record["task_id"]]
            write_log(record, event, details, finished_tasks, time=time)
        except Exception:
            logging.getLogger(__name__).exception("合成执行日志写入或清理失败")
        finally:
            LOG_QUEUE.task_done()


def close_logs() -> None:
    """调用方停止提交后，等已入队日志全部写完再退出；必须早于数据库关闭。"""
    global _writer
    if _writer is not None:
        LOG_QUEUE.put(None)
        _writer.join()
        _writer = None


def read_log(task_id: str) -> dict:
    """待恢复时只读完整快照，否则读九文件；旧目录缺少新模块时返回空数组。"""
    folder = LOG_ROOT / "video_composition" / task_id
    pending = folder / ".pending.json"
    if pending.exists():
        return json.loads(pending.read_text(encoding="utf-8"))
    return {name: json.loads(path.read_text(encoding="utf-8")) if (path := folder / f"{name}.json").exists()
            else {key: [] for key in ("input", "output", "execute_log", "error_log")} for name in MODULES}


def write_modules(folder: Path, columns: dict) -> None:
    """调用方持锁且已有完整恢复快照；九文件全部替换成功后才删除快照。"""
    for name in MODULES:
        write_atomic(folder / f"{name}.json", json.dumps(columns[name], ensure_ascii=False, indent=2))
    (folder / ".pending.json").unlink()


def recover_logs() -> None:
    """启动时补齐已提交快照、丢弃未提交的临时快照；失败保留恢复依据，不阻断合成。"""
    with LOG_LOCK:
        for folder in (LOG_ROOT / "video_composition").glob("*/"):
            try:
                pending = folder / ".pending.json"
                if pending.exists():
                    write_modules(folder, json.loads(pending.read_text(encoding="utf-8")))
                (folder / ".pending.tmp").unlink(missing_ok=True)
            except (OSError, ValueError):
                logging.getLogger(__name__).exception("合成任务 %s 日志快照恢复失败", folder.name)


def query_log(task_id: str, module: str) -> dict | None:
    """锁内返回字段内去重的日志或全部错误文件；兼容旧引用，不写回文件、不访问数据库。"""
    with LOG_LOCK:
        folder = LOG_ROOT / "video_composition" / task_id
        if not folder.is_dir():
            return None
        if module == "error":
            try:
                paths = sorted((folder / "errors").iterdir())
            except FileNotFoundError:
                return {"files": []}
            return {"files": [
                {"name": path.name, "content": path.read_text(encoding="utf-8")}
                for path in paths if path.name.endswith(".log") and path.is_file()
            ]}
        return compact_columns(read_log(task_id))[module]


def write_log(record: dict, event: str, details: dict, finished_tasks, *, time=None) -> None:
    """锁内先提交完整恢复快照，再替换九文件；失败后的追加从完整快照继续。"""
    with LOG_LOCK:
        task_id = record["task_id"]
        folder = LOG_ROOT / "video_composition" / task_id
        columns = add_event(read_log(task_id), event, record, details, time or datetime.now(BEIJING), folder=folder)
        folder.mkdir(parents=True, exist_ok=True)
        write_atomic(folder / ".pending.json", json.dumps(columns, ensure_ascii=False))
        write_modules(folder, columns)
        cleanup(finished_tasks)


def cleanup(finished_tasks) -> None:
    """写入锁内统计整个 .log；仅超限时按文件最新修改时间删除已结束任务目录。"""
    files = [(path, path.stat()) for path in LOG_ROOT.rglob("*") if path.is_file() and not path.is_symlink()]
    total = sum(stat.st_size for _, stat in files)
    if total <= MAX_BYTES:
        return
    sizes, modified = {}, {}
    for path, stat in files:
        parts = path.relative_to(LOG_ROOT).parts
        if len(parts) >= 3 and parts[0] == "video_composition":
            task_id = parts[1]
            sizes[task_id] = sizes.get(task_id, 0) + stat.st_size
            modified[task_id] = max(modified.get(task_id, 0), stat.st_mtime_ns)
    finished = finished_tasks()
    with WRITER_LOCK:
        for task_id in sorted((set(sizes) & finished) - PENDING.keys(), key=modified.get):
            if (LOG_ROOT / "video_composition" / task_id / ".pending.json").exists():
                continue
            shutil.rmtree(LOG_ROOT / "video_composition" / task_id)
            total -= sizes[task_id]
            if total <= MAX_BYTES:
                break
