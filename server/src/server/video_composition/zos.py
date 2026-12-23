"""将 IMS 临时成片和第 3 帧 PNG 转存到 ZOS，并核实公开读取；`upload_public` 也供 Remotion 叠加视频复用。"""

import base64
from contextlib import closing
import hashlib
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import boto3
from boto3.s3.transfer import TransferConfig
from botocore.config import Config
from botocore.exceptions import ClientError
import httpx

from .settings import ZosSettings
from .execution_log import exception_details


def extract_third_frame(video: Path, image: Path, timeout: float) -> None:
    """按解码顺序提取索引 2 的画面；不足三帧时不生成图片。"""
    subprocess.run(
        ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-i", str(video),
         "-map", "0:v:0", "-vf", r"select=eq(n\,2)", "-frames:v", "1",
         "-f", "image2", "-update", "1", str(image)],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout,
    )
    if not image.is_file() or image.stat().st_size == 0:
        raise ValueError("IMS 成片不足三帧，无法生成封面")


def content_md5(request, **kwargs) -> None:
    """签名前把批量删除的 CRC32 校验换回 Content-MD5。

    botocore 1.36 起对必须校验的 DeleteObjects 只发 `x-amz-checksum-crc32`，`when_required` 也不会改回 MD5；
    阿里云 OSS 等 S3 兼容存储的批量删除要求 Content-MD5，缺少时拒绝请求，对象就删不掉。
    """
    for name in list(request.headers.keys()):
        if name.lower().startswith("x-amz-checksum-") or name.lower() == "x-amz-sdk-checksum-algorithm":
            del request.headers[name]
    body = request.body.encode() if isinstance(request.body, str) else request.body or b""
    del request.headers["Content-MD5"]
    request.headers["Content-MD5"] = base64.b64encode(hashlib.md5(body).digest()).decode()


def storage_client(settings: ZosSettings, timeout: float):
    """ZOS 遵循进程代理与 NO_PROXY，保持 TLS 校验和有界超时；调用方负责关闭。"""
    client = boto3.client(
        "s3", endpoint_url=settings.zos_api_endpoint, region_name=settings.zos_region,
        aws_access_key_id=settings.zos_access_key_id.get_secret_value(),
        aws_secret_access_key=settings.zos_secret_access_key.get_secret_value(),
        config=Config(s3={"addressing_style": "path" if settings.zos_force_path_style else "virtual"},
                      connect_timeout=timeout, read_timeout=timeout, retries={"max_attempts": 1},
                      request_checksum_calculation="when_required", response_checksum_validation="when_required"),
    )
    client.meta.events.register("before-sign.s3.DeleteObjects", content_md5)
    return client


def upload_public(files: list[tuple[Path, str, str]], settings: ZosSettings, timeout: float, *, log=None) -> list[str]:
    """逐个上传为 public-read，核对大小并匿名读取首字节；返回与输入同序的公开地址。"""
    urls = [f"{settings.zos_web_url.rstrip('/')}/{key}" for _, key, _ in files]
    storage = storage_client(settings, timeout)
    with closing(storage), httpx.Client(timeout=timeout, follow_redirects=False) as client:
        for (path, object_key, content_type), url in zip(files, urls):
            if log:
                log("step_started", {"step": "zos_publish", "input": {"object_key": object_key, "content_type": content_type, "bytes": path.stat().st_size}})
            with path.open("rb") as file:
                # 串行发送分片，避免 ZOS 并行上传时 TLS 连接提前断开；仍保留大文件分片能力。
                storage.upload_fileobj(file, settings.zos_bucket, object_key,
                                       ExtraArgs={"ACL": "public-read", "ContentType": content_type},
                                       Config=TransferConfig(use_threads=False))
            if storage.head_object(Bucket=settings.zos_bucket, Key=object_key)["ContentLength"] != path.stat().st_size:
                raise ValueError("ZOS 对象大小与本地文件不一致")
            with client.stream("GET", url, headers={"Range": "bytes=0-0"}) as response:
                response.raise_for_status()
                if response.status_code not in (200, 206) or not next(response.iter_bytes(chunk_size=1), b""):
                    raise ValueError("ZOS 对象尚不能匿名读取")
                if log:
                    log("step_finished", {"step": "zos_publish", "output": {"object_key": object_key, "url": url,
                        "bytes": path.stat().st_size, "size_verified": True, "anonymous_http_status": response.status_code}})
    return urls


def _is_not_found(exc: ClientError) -> bool:
    """判断 S3/ZOS `head_object` 异常是否为对象不存在（含无 ListBucket 权限时返回的 403）。"""
    status = exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
    code = str(exc.response.get("Error", {}).get("Code", ""))
    return status in (403, 404) or code in {"403", "404", "NoSuchKey", "NotFound", "AccessDenied"}


def check_public_object(
    object_key: str,
    expected_size: int,
    settings: ZosSettings,
    timeout: float,
    *,
    raise_on_read_error: bool = False,
) -> str | None:
    """检查 ZOS 对象是否已存在、字节数一致且可匿名读取；命中返回公开地址，缺失返回 None；可选在匿名探测传输/5xx/408/429 故障时显式抛错。"""
    url = f"{settings.zos_web_url.rstrip('/')}/{object_key}"
    storage = storage_client(settings, timeout)
    with closing(storage):
        try:
            head = storage.head_object(Bucket=settings.zos_bucket, Key=object_key)
        except ClientError as exc:
            if not _is_not_found(exc):
                raise
            return None
    if head.get("ContentLength") != expected_size:
        return None
    with httpx.Client(timeout=timeout, follow_redirects=False) as client:
        try:
            with client.stream("GET", url, headers={"Range": "bytes=0-0"}) as response:
                if response.status_code in (200, 206) and next(response.iter_bytes(chunk_size=1), b""):
                    return url
                if raise_on_read_error and (response.status_code >= 500 or response.status_code in {408, 429}):
                    raise RuntimeError(f"ZOS 公开读取探测返回 HTTP {response.status_code}")
        except httpx.HTTPError:
            if raise_on_read_error:
                raise
            return None
    return None


def upload_public_if_absent(
    path: Path,
    object_key: str,
    content_type: str,
    settings: ZosSettings,
    timeout: float,
    *,
    log=None,
) -> tuple[str, bool]:
    """按内容寻址 key 先以 `head_object` 判重并核验大小与匿名可读，命中则跳过上传并返回 `(url, True)`。"""
    expected_size = path.stat().st_size
    existing = check_public_object(object_key, expected_size, settings, timeout)
    if existing is not None:
        if log:
            log("step_finished", {"step": "zos_publish", "output": {
                "object_key": object_key, "url": existing, "bytes": expected_size, "reused": True,
            }})
        return existing, True
    uploaded_url = upload_public([(path, object_key, content_type)], settings, timeout, log=log)[0]
    return uploaded_url, False


def object_prefix(data: dict) -> str:
    """由持久化任务来源选择对象目录，普通任务与历史任务使用原前缀。"""
    return "imv/playground" if data.get("playground") else "imv/video_composition"


def copy_video(source_url: str, task_id: str, settings: ZosSettings, timeout: float, *, prefix: str = "imv/video_composition", log=None) -> tuple[str, str]:
    """同一次下载生成视频和公开 PNG；两者核验通过后只返回视频地址。"""
    key = f"{prefix}/{task_id}.mp4"
    image_key = f"{prefix}/{task_id}.png"
    step = "zos_download"
    try:
        with TemporaryDirectory() as directory, httpx.Client(timeout=timeout, follow_redirects=False) as client:
            video = Path(directory) / "video.mp4"
            image = Path(directory) / "frame.png"
            if log:
                log("step_started", {"step": step, "input": {"aliyun_video_url": source_url}})
            with video.open("wb") as file, client.stream("GET", source_url, headers={"Accept-Encoding": "identity"}) as response:
                response.raise_for_status()
                if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                    raise ValueError("IMS 成片返回了压缩传输内容")
                declared = response.headers.get("Content-Length")
                size = 0
                for chunk in response.iter_bytes():
                    size += len(chunk)
                    file.write(chunk)
                if size == 0 or (declared is not None and size != int(declared)):
                    raise ValueError("IMS 成片下载不完整")
            if log:
                log("step_finished", {"step": step, "output": {"bytes": size, "http_status": response.status_code}})
            step = "zos_cover"
            if log:
                log("step_started", {"step": step, "input": {"video_bytes": size, "frame_index": 2}})
            extract_third_frame(video, image, timeout)
            if log:
                log("step_finished", {"step": step, "output": {"filename": image.name, "bytes": image.stat().st_size}})
            step = "zos_publish"
            public_url, _ = upload_public(
                [(video, key, "video/mp4"), (image, image_key, "image/png")], settings, timeout, **({"log": log} if log else {}),
            )
    except Exception as exc:
        if log:
            log("step_failed", {"step": step, **exception_details(exc)})
        raise
    return key, public_url
