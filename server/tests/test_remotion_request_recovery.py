"""模型请求重试与协议恢复边界；内存 HTTP/SSE 夹具不访问真实模型或凭据。"""

import asyncio
import json
import httpx
import pytest
from pydantic import SecretStr

from server.remotion_templates.models import DialogueOutput
from server.remotion_templates.provider import Budget, ModelContractFailure, ModelFailure, Provider
from server.remotion_templates.settings import Settings


class ResponseStream(httpx.AsyncByteStream):
    """按顺序发送字节或抛出异常，记录连接是否在失败/重试前关闭。"""

    def __init__(self, *items):
        """保存确定的网络事件，不使用计时或真实连接。"""
        self.items = items
        self.closed = False

    async def __aiter__(self):
        """使用真实 HTTPX 响应读取路径注入流片段和传输故障。"""
        for item in self.items:
            if isinstance(item, Exception):
                raise item
            yield item

    async def aclose(self):
        """记录流资源清理，允许 HTTPX 正常关闭响应。"""
        self.closed = True


@pytest.fixture
def retry_waits(monkeypatch):
    """跳过退避时间但保留次数和延迟断言，避免测试真实等待。"""
    delays = []

    async def sleep(delay):
        """收集宿主请求的退避延迟。"""
        delays.append(delay)

    monkeypatch.setattr("server.remotion_templates.provider.asyncio.sleep", sleep)
    return delays


def provider(handler, **settings):
    """使用独立配置和内存传输，真实走 Provider 的解析与分类。"""
    return Provider(Settings(_env_file=None, actor_model="offline", actor_api_key=SecretStr("PRIVATE_KEY"), **settings),
                    transport=httpx.MockTransport(handler))


def answer():
    """构造成功重试的完整 JSON 回执，尚未返回前不得执行任何工具。"""
    return httpx.Response(200, json={"usage": {"total_tokens": 7}, "choices": [{
        "finish_reason": "stop", "message": {"role": "assistant", "content": '{"answer":"完成"}'},
    }]})


@pytest.mark.parametrize("body,content_type", [
    (b'{PRIVATE_INVALID_JSON', 'application/json'),
    (b'data: {PRIVATE_INVALID_JSON\n\n', 'text/event-stream'),
    (b'[]', 'application/json'),
    (b'{"choices":[null]}', 'application/json'),
    (b'{"choices":[{"finish_reason":"stop","message":null}]}', 'application/json'),
    (b'data: {"choices":[{"index":1,"delta":{}}]}\n\n', 'text/event-stream'),
])
def test_malformed_response_remains_recoverable_without_transport_retry(body, content_type, retry_waits):
    """坏 JSON、错误容器和畸形 SSE 仍归为可纠正的协议失败，且不重发同一请求。"""
    requests = []

    def respond(request):
        """返回指定的畸形完整响应。"""
        requests.append(request)
        return httpx.Response(200, content=body, headers={"content-type": content_type})

    with pytest.raises(ModelContractFailure) as failure:
        asyncio.run(provider(respond).ask(DialogueOutput, "s", "u", Budget()))
    assert "PRIVATE_" not in str(failure.value)
    assert len(requests) == 1 and retry_waits == []


@pytest.mark.parametrize("error", [httpx.ReadError, httpx.ReadTimeout])
@pytest.mark.parametrize("started", [False, True])
def test_only_transport_failures_before_response_bytes_are_retried(error, started, retry_waits, tmp_path):
    """已收到内容后中断立即失败；首字节前故障可重试，先关闭旧流且只记一次逻辑调用。"""
    fragment = b'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"PRIVATE_PARTIAL"}}]}\n\n'
    stream = ResponseStream(*([fragment] if started else []), error("PRIVATE_TRANSPORT"))
    requests = []

    def respond(request):
        """首次请求流式失败，任何重试都必须发生在旧响应关闭后。"""
        requests.append(request)
        if len(requests) == 1:
            return httpx.Response(200, stream=stream, headers={"content-type": "text/event-stream"})
        assert stream.closed
        return answer()

    budget = Budget(audit_path=tmp_path / "audit.jsonl")
    operation = provider(respond).ask(DialogueOutput, "s", "u", budget)
    if started:
        with pytest.raises(ModelFailure) as failure:
            asyncio.run(operation)
        assert not isinstance(failure.value, ModelContractFailure)
        assert len(requests) == 1 and retry_waits == []
        assert budget.tokens == 0
    else:
        assert asyncio.run(operation).answer == "完成"
        assert len(requests) == 2 and retry_waits == [2.0]
        assert budget.tokens == 7
    assert stream.closed and budget.calls == 1
    assert "PRIVATE_" not in budget.audit_path.read_text()


@pytest.mark.parametrize("status", [429, 500, 502, 503, 504, 520, 524, 529, 599])
def test_all_documented_server_errors_can_recover(status, retry_waits):
    """含模型网关常见 529 在内的 429/5xx 全部遵循有界重试策略。"""
    requests = []

    def respond(request):
        """首次上游失败后恢复，测试不等待真实网关。"""
        requests.append(request)
        return httpx.Response(status) if len(requests) == 1 else answer()

    assert asyncio.run(provider(respond).ask(DialogueOutput, "s", "u", Budget())).answer == "完成"
    assert len(requests) == 2 and retry_waits == [2.0]


@pytest.mark.parametrize("error", [httpx.UnsupportedProtocol, httpx.LocalProtocolError, httpx.DecodingError])
def test_deterministic_http_errors_are_sanitized_without_retries(error, retry_waits):
    """非法协议、请求头或编码不是瞬时故障；不重发，也不直接冒出 HTTPX 内部错误。"""
    requests = []

    def respond(request):
        """注入带敏感说明的确定性 HTTP 错误。"""
        requests.append(request)
        raise error("PRIVATE_KEY invalid request", request=request)

    with pytest.raises(ModelFailure) as failure:
        asyncio.run(provider(respond).ask(DialogueOutput, "s", "u", Budget()))
    assert "PRIVATE_KEY" not in str(failure.value)
    assert len(requests) == 1 and retry_waits == []


def test_setting_zero_retries_preserves_single_attempt(retry_waits):
    """显式关闭重试仍按原始单请求路径失败，不等待也不重发。"""
    requests = []

    def respond(request):
        """持续返回限流，以验证禁用配置确实生效。"""
        requests.append(request)
        return httpx.Response(429)

    with pytest.raises(ModelFailure, match="HTTP 429"):
        asyncio.run(provider(respond, model_retries=0).ask(DialogueOutput, "s", "u", Budget()))
    assert len(requests) == 1 and retry_waits == []


@pytest.mark.parametrize("body,content_type", [
    (b'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"partial"}}]}\n\n', "text/event-stream"),
    (b'x' * 2_000_001, "application/json"),
], ids=["missing-done", "oversized-json"])
def test_incomplete_and_oversized_responses_never_retry(body, content_type, retry_waits):
    """拒绝不完整/超大响应；显式用例名避免 pytest -v 把 2 MB 数据写进 CI 日志。"""
    stream = ResponseStream(body)
    requests = []

    def respond(request):
        """通过真实流读取触发确定性失败，同时检查连接关闭。"""
        requests.append(request)
        return httpx.Response(200, stream=stream, headers={"content-type": content_type})

    with pytest.raises(ModelFailure) as failure:
        asyncio.run(provider(respond).ask(DialogueOutput, "s", "u", Budget()))
    assert not isinstance(failure.value, ModelContractFailure)
    assert stream.closed and len(requests) == 1 and retry_waits == []


def test_task_deadline_interrupts_backoff_and_preserves_phase_accounting(tmp_path):
    """任务总期限不被重试扩展，等待中超时仍按原角色结算一次调用并清理作用域。"""
    requests = []

    def respond(request):
        """一次限流后进入长退避，由外层期限立即终止。"""
        requests.append(request)
        return httpx.Response(429)

    budget = Budget(audit_path=tmp_path / "audit.jsonl")

    async def scenario():
        """模拟 Runtime 的整任务超时，禁止实际等待完整退避周期。"""
        with pytest.raises(TimeoutError):
            async with asyncio.timeout(0.1):
                with budget.phase("outer"):
                    await provider(respond, model_retry_delay_seconds=30).ask(DialogueOutput, "s", "u", budget)

    asyncio.run(scenario())
    assert len(requests) == 1
    assert budget.summary()["outer_calls"] == 1 and budget.active_phase is None
    assert '"event": "model_retry"' in budget.audit_path.read_text()


@pytest.mark.parametrize("field,value", [
    ("model_retries", -1), ("model_retries", 6), ("model_retries", 1.5),
    ("model_retry_delay_seconds", 0), ("model_retry_delay_seconds", 31),
    ("model_retry_delay_seconds", float("nan")),
])
def test_invalid_retry_settings_are_rejected(field, value):
    """重试次数及延迟的非法值在配置加载时拒绝，不进入执行循环。"""
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        Settings(_env_file=None, **{field: value})


def test_retry_settings_follow_environment_precedence(tmp_path, monkeypatch):
    """环境文件和进程环境可覆盖默认重试策略，客户端配置不包含服务端重试开关。"""
    from server.remotion_templates.settings import ClientSettings

    defaults = Settings(_env_file=None)
    assert (defaults.model_retries, defaults.model_retry_delay_seconds) == (2, 2.0)
    env = tmp_path / "retry.env"
    env.write_text("IMV_MODEL_RETRIES=1\nIMV_MODEL_RETRY_DELAY_SECONDS=0.5\n")
    configured = Settings(_env_file=env)
    assert (configured.model_retries, configured.model_retry_delay_seconds) == (1, 0.5)
    monkeypatch.setenv("IMV_MODEL_RETRIES", "0")
    assert Settings(_env_file=env).model_retries == 0
    assert "model_retries" not in ClientSettings.model_fields


def sse(*events):
    """把事件对象编码成完整的 SSE 响应体，最后以 [DONE] 结束。"""
    return "".join(f"data: {json.dumps(event, ensure_ascii=False)}\n\n" for event in events).encode() + b"data: [DONE]\n\n"


def test_empty_string_finish_reason_on_intermediate_chunks_is_not_a_finish(retry_waits):
    """部分网关在每个非末尾数据块里发 finish_reason:""而不是 null，只有真正的结束原因才算完成。

    修复前空字符串被当作已结束，下一个带内容的数据块触发
    “Completion changed after its finish reason”，每一轮都变成协议失败且用量为 0。
    """
    chunk = lambda delta, finish: {"choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
    body = sse(
        chunk({"role": "assistant", "content": '{"answer":'}, ""),
        chunk({"content": '"完成"}'}, ""),
        {**chunk({"role": "assistant", "content": ""}, "stop"), "usage": {"total_tokens": 7}},
    )
    requests = []

    def respond(request):
        """返回带空字符串 finish_reason 的流式响应。"""
        requests.append(request)
        return httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})

    result = asyncio.run(provider(respond).ask(DialogueOutput, "s", "u", Budget()))
    assert result.answer == "完成" and len(requests) == 1


@pytest.mark.parametrize("finish", [0, False, []])
def test_non_string_finish_reason_is_still_rejected(finish):
    """只放宽空字符串；其他非字符串的结束原因仍是协议错误。"""
    from server.remotion_templates.completion_stream import Completion

    with pytest.raises(ValueError):
        Completion().accept({"choices": [{"index": 0, "delta": {"role": "assistant"}, "finish_reason": finish}]})


def test_content_after_a_real_finish_reason_is_still_rejected():
    """真正的结束原因出现后再有内容或再次结束仍被拒绝。"""
    from server.remotion_templates.completion_stream import Completion

    completion = Completion()
    completion.accept({"choices": [{"index": 0, "delta": {"role": "assistant", "content": "a"}, "finish_reason": "stop"}]})
    with pytest.raises(ValueError, match="after its finish reason"):
        completion.accept({"choices": [{"index": 0, "delta": {"content": "b"}, "finish_reason": None}]})


def test_stream_ending_without_finish_reason_retries_and_recovers(retry_waits, tmp_path):
    """网关以 [DONE] 结束流但缺少 finish_reason 时未接受任何半截输出，按既有退避策略自动重试并恢复。"""
    no_finish = sse(
        {"choices": [{"index": 0, "delta": {"role": "assistant", "content": '{"answer":'}}]},
    )
    requests = []

    def respond(request):
        """首次缺少 finish_reason，第二次返回完整回答。"""
        requests.append(request)
        if len(requests) == 1:
            return httpx.Response(200, content=no_finish, headers={"content-type": "text/event-stream"})
        return answer()

    budget = Budget(audit_path=tmp_path / "audit.jsonl")
    result = asyncio.run(provider(respond).ask(DialogueOutput, "s", "u", budget))
    assert result.answer == "完成"
    assert len(requests) == 2 and retry_waits == [2.0] and budget.calls == 1
    assert '"event": "model_retry"' in budget.audit_path.read_text(encoding="utf-8")


def test_non_200_error_detail_is_sanitized_into_private_audit_and_client_is_reused(retry_waits, tmp_path):
    """非 200 响应在私有审计里记录脱敏后的错误摘要（去除密钥）同时对外保持固定文案；同事件循环内复用 HTTPX 连接池并在 close() 后关闭。"""
    requests = []

    def respond(request):
        """首次返回带密钥回显的 400 错误体，后续返回正常回答。"""
        requests.append(request)
        if len(requests) == 1:
            return httpx.Response(400, json={"error": {"type": "MissingSessionID", "code": "bad_req", "message": "key PRIVATE_KEY rejected"}})
        return answer()

    p = provider(respond)
    budget = Budget(audit_path=tmp_path / "audit.jsonl")

    async def scenario():
        """在同一事件循环内先后触发失败与两次成功请求，验证连接池复用与关闭。"""
        with pytest.raises(ModelFailure, match="HTTP 400") as failure:
            await p.ask(DialogueOutput, "s", "u", budget)
        assert "PRIVATE_KEY" not in str(failure.value) and "MissingSessionID" not in str(failure.value)
        first_client = p._client
        assert first_client is not None and not first_client.is_closed
        assert (await p.ask(DialogueOutput, "s", "u", Budget())).answer == "完成"
        assert p._client is first_client
        assert (await p.ask(DialogueOutput, "s", "u", Budget())).answer == "完成"
        assert p._client is first_client
        await p.close()
        assert first_client.is_closed and p._client is None

    asyncio.run(scenario())
    events = [json.loads(line) for line in budget.audit_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    http_err = next(e for e in events if e["event"] == "model_http_error")
    assert http_err["status_code"] == 400
    assert "MissingSessionID" in http_err["detail"] and "bad_req" in http_err["detail"]
    assert "PRIVATE_KEY" not in http_err["detail"] and "[redacted]" in http_err["detail"]


def test_non_200_strips_terminal_control_sequences_and_caps_chunk_reads(retry_waits, tmp_path):
    """非 200 响应剥离 ANSI 转义与终端控制字符防日志注入，且单块超大错误体按剩余字节上限截断读取。"""
    chunks_yielded = 0

    class OversizedErrorStream(httpx.AsyncByteStream):
        """先发出带控制序列的 4 KiB 单块，若继续拉取再发出第二块以验证早停。"""

        async def __aiter__(self):
            """Yield an oversized chunk with ANSI escapes and control characters."""
            nonlocal chunks_yielded
            chunks_yielded += 1
            yield b"\x1b[31mFORGED\x1b[0m\x07\r\nline2 " + (b"A" * 4096)
            chunks_yielded += 1
            yield b"SHOULD_NOT_BE_READ"

    budget = Budget(audit_path=tmp_path / "audit.jsonl")
    p = provider(lambda _req: httpx.Response(400, stream=OversizedErrorStream()))
    with pytest.raises(ModelFailure, match="HTTP 400"):
        asyncio.run(p.ask(DialogueOutput, "s", "u", budget))
    assert chunks_yielded == 1
    events = [json.loads(line) for line in budget.audit_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    detail = next(e["detail"] for e in events if e["event"] == "model_http_error")
    assert "\x1b" not in detail and "\x07" not in detail and "\r" not in detail and "\n" not in detail
    assert detail.startswith("FORGED line2 ") and len(detail) <= 300


def test_provider_tracks_pooled_clients_per_event_loop(retry_waits):
    """同一 Provider 在两个事件循环上使用时分别跟踪各自连接池，互不覆盖且可在各自循环独立关闭。"""
    p = provider(lambda _req: answer())
    loop_a = asyncio.new_event_loop()
    loop_b = asyncio.new_event_loop()
    try:
        assert loop_a.run_until_complete(p.ask(DialogueOutput, "s", "u", Budget())).answer == "完成"
        client_a = p._clients[loop_a]
        assert loop_b.run_until_complete(p.ask(DialogueOutput, "s", "u", Budget())).answer == "完成"
        client_b = p._clients[loop_b]
        assert client_a is not client_b and loop_a in p._clients and loop_b in p._clients
        loop_b.run_until_complete(p.close())
        assert client_b.is_closed and not client_a.is_closed and loop_a in p._clients
        loop_a.run_until_complete(p.close())
        assert client_a.is_closed and len(p._clients) == 0
    finally:
        loop_a.close()
        loop_b.close()
