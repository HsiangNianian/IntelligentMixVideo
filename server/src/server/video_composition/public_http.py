"""分段混剪的媒体与回调直链校验。入队时检查字面地址，连接前解析并将连接固定到公网 IP。"""

import asyncio
from ipaddress import IPv4Address, IPv6Address, ip_address
import socket
from typing import Annotated

import httpx
from pydantic import AfterValidator, HttpUrl, TypeAdapter


def media_url(value: str) -> str:
    """接受无用户信息的 HTTP(S) 直链，保留调用方原始 URL。"""
    parsed = TypeAdapter(HttpUrl).validate_python(value)
    if value != value.strip() or any(c.isspace() for c in value) or parsed.username is not None or parsed.password is not None or parsed.fragment is not None:
        raise ValueError("媒体必须为不含空白、用户信息或片段的 HTTP(S) 直链")
    return value


MediaURL = Annotated[str, AfterValidator(media_url)]


def _require_public(address: IPv4Address | IPv6Address) -> None:
    """仅接受可公网单播的地址，IPv4 映射地址按实际 IPv4 目的地判断。"""
    if isinstance(address, IPv6Address) and address.ipv4_mapped is not None:
        address = address.ipv4_mapped
    if not address.is_global or address.is_multicast or address.is_reserved:
        raise ValueError("分段媒体与回调必须使用公网地址")


def _public_url(value: str) -> str:
    """校验两端均能解析的 HTTP(S) 直链，签名路径和参数按原样保存。"""
    try:
        url = httpx.URL(value)
    except httpx.InvalidURL as exc:
        raise ValueError("无效的分段媒体或回调地址") from exc
    if not url.is_absolute_url or url.userinfo or "\\" in value:
        raise ValueError("需要有效的 HTTP(S) 直链")
    host = HttpUrl(value).host.strip("[]").rstrip(".").lower()
    if not host or host == "localhost" or host.endswith(".localhost"):
        raise ValueError("分段媒体与回调必须使用公网地址")
    try:
        address = ip_address(host)
    except ValueError:
        # 域名留给请求钩子解析，不在受理时请求 DNS 或访问未使用的备用素材。
        return value
    _require_public(address)
    return value


PublicURL = Annotated[MediaURL, AfterValidator(_public_url)]


async def _pin_address(request: httpx.Request) -> None:
    """拒绝混有非公网地址的解析结果；保留原 Host 和 TLS 主机名，连接时不再解析域名。"""
    host = request.url.raw_host.decode("ascii")
    records = await asyncio.get_running_loop().getaddrinfo(host, request.url.port, type=socket.SOCK_STREAM)
    addresses = [ip_address(record[4][0]) for record in records]
    if not addresses:
        raise ValueError("分段媒体或回调地址无法解析")
    for address in addresses:
        _require_public(address)
    # 双栈域名优先 IPv4，兼容只开通 IPv4 出口的合成节点。
    target = min(addresses, key=lambda address: address.version)
    request.extensions["sni_hostname"] = host
    request.url = request.url.copy_with(host=str(target))


def client(timeout: float) -> httpx.AsyncClient:
    """一次出站操作独占客户端，禁止代理代解析和自动跟随重定向。"""
    return httpx.AsyncClient(timeout=timeout, trust_env=False, follow_redirects=False,
                             event_hooks={"request": [_pin_address]})
