"""Bounded Chat Completions streams for the Outer, Plan and Executor ReAct layers."""

import asyncio
import base64
import json
import logging
import re
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from typing import TypeVar
from weakref import WeakKeyDictionary

import httpx
from PIL import Image
from pydantic import BaseModel, ValidationError

from .settings import Settings
from .context import AssistantMessage, Conversation, image_message
from .completion_stream import StreamFailure, read_completion

Output = TypeVar("Output", bound=BaseModel)

# One request's PNG bytes before base64, including window references and trailing review frames.
_IMAGE_BYTE_LIMIT = 30 * 1024 * 1024
# Base64 expands the image budget to 40 MiB; reserve another 2 MiB for text and JSON framing.
_REQUEST_BYTE_LIMIT = _IMAGE_BYTE_LIMIT * 4 // 3 + 2 * 1024 * 1024


def model_image(path: Path) -> bytes:
    """Composite alpha onto neutral gray for model visibility; leave stored source/preview bytes intact."""
    with Image.open(path) as image:
        rgba = image.convert("RGBA")
        background = Image.new("RGBA", rgba.size, (128, 128, 128, 255))
        background.alpha_composite(rgba)
        buffer = BytesIO()
        background.convert("RGB").save(buffer, format="PNG")
        return buffer.getvalue()


# The long side of a low-detail image: enough to tell what a reference shows, for a layer that only routes the request.
LOW_DETAIL_SIDE = 512


def _image_content(paths: list[Path], *, label: str, detail: str = "high") -> list[dict]:
    """Encode all request images under the shared 30 MiB pre-base64 limit; low detail also shrinks them."""
    content = []
    size = 0
    for path in paths:
        data = model_image(path)
        if detail == "low":
            with Image.open(BytesIO(data)) as image:
                image.thumbnail((LOW_DETAIL_SIDE, LOW_DETAIL_SIDE))
                buffer = BytesIO()
                image.save(buffer, format="PNG")
                data = buffer.getvalue()
        size += len(data)
        if size > _IMAGE_BYTE_LIMIT:
            raise ModelFailure(f"{label} images exceed the bounded model request size.")
        content.append(
            {
                "type": "image_url",
                "image_url": {
                    "url": "data:image/png;base64," + base64.b64encode(data).decode(),
                    "detail": detail,
                },
            }
        )
    return content


def expand_image_paths(messages: list[dict], detail: str = "high") -> None:
    """Encode all request image paths in place under one budget, preserving window and trailing-frame positions."""
    holders = [message for message in messages if isinstance(message.get("content"), list)]
    paths = [Path(item["path"]) for message in holders for item in message["content"] if item.get("type") == "image_path"]
    encoded = iter(_image_content(paths, label="Reference", detail=detail))
    for message in holders:
        message["content"] = [next(encoded) if item.get("type") == "image_path" else item for item in message["content"]]


class ModelFailure(RuntimeError):
    """A sanitized provider, budget or output-contract failure safe to expose to API clients."""


# 连接失败、超时与上游限流/不可用都是瞬时故障，等待后重试；其余状态码是配置或权限问题。
_RETRYABLE_STATUS = frozenset({429, *range(500, 600)})
# 指数退避的上限，避免一次任务把时间全花在等待上。
_MAX_RETRY_DELAY_SECONDS = 30.0


class RetryableRequest(RuntimeError):
    """A transient transport or upstream failure the provider may retry after a wait.

    The message is what the caller reports if every attempt fails, and `cause`
    keeps the original exception for that final failure.
    """

    def __init__(self, message: str, cause: Exception | None = None) -> None:
        """Keep the public message and the underlying exception together."""
        super().__init__(message)
        self.cause = cause


class ModelContractFailure(ModelFailure):
    """A recoverable model protocol error; the harness may steer another turn within the same budget."""


class ExecutionFailure(ModelFailure):
    """A domain recovery boundary stopped execution with a specific, public-safe reason."""

    def __init__(self, code: str, message: str):
        """Keep recovery classification separate from provider transport errors."""
        super().__init__(message)
        self.code = code


# Says what the reference images are in the message of the Executor's window that holds them.
REFERENCE_IMAGES_LABEL = "The user's reference images, one-to-one and in order with user_intent.reference_images; each entry's source and meaning say whether it came with the original request, with the current instruction, or as the answer to a numbered clarification. Interpret only the requested Sprite appearance, not application chrome or scenery."


def request_cost(body: dict) -> tuple[int, int, int]:
    """Estimate input with UTF-8 bytes/2 and 2048 tokens per image; provider-independent heuristic, not billing."""
    images = 0

    def without_images(value):
        """Count image blocks without treating their base64 transport bytes as text tokens."""
        nonlocal images
        if isinstance(value, dict):
            if value.get("type") == "image_url":
                images += 1
                return {"type": "image_url"}
            return {key: without_images(item) for key, item in value.items()}
        if isinstance(value, list):
            return [without_images(item) for item in value]
        return value

    size = len(json.dumps(without_images(body), ensure_ascii=False).encode())
    return (size + 1) // 2 + images * 2048, images, size


@dataclass
class Budget:
    """One run shares accounting across exactly the Outer, Plan and Executor layers."""

    calls: int = 0
    tokens: int = 0
    phases: dict[str, dict[str, int]] = field(default_factory=dict)
    audit_path: Path | None = None
    on_progress: Callable[[str], None] | None = None
    on_round: Callable[[dict], None] | None = None
    active_phase: str | None = None
    # The public reply of a finished free-form task (summary, choices, suggestions), which the runtime shows the user.
    reply: dict | None = None
    # Input tokens the provider served from its prefix cache in this run; None until it reports them, so a reported zero stays visible.
    cached_tokens: int | None = None
    _start: tuple[int, int] = (0, 0)

    def progress(self, phase: str) -> None:
        """Send host-selected phase codes to this run's persistence boundary, never model prose."""
        if self.on_progress is not None:
            self.on_progress(phase)

    def round(self, record: dict) -> None:
        """Send one finished ReAct round (calls with their clipped arguments, no result payloads) to persistence."""
        if self.on_round is not None:
            self.on_round(record)

    def record(self, event: str, **data) -> None:
        """Append private execution facts independently of the bounded model conversation."""
        if self.audit_path is not None:
            self.audit_path.parent.mkdir(parents=True, exist_ok=True)
            with self.audit_path.open("a", encoding="utf-8") as stream:
                stream.write(
                    json.dumps(
                        {"time": datetime.now(UTC).isoformat(), "event": event, **data},
                        ensure_ascii=False,
                    )
                    + "\n"
                )

    def summary(self) -> dict[str, int]:
        """Expose flat integer counters compatible with the stored job usage contract."""
        result = {"calls": self.calls, "tokens": self.tokens}
        if self.cached_tokens is not None:
            result["cached_tokens"] = self.cached_tokens
        for name, usage in self.phases.items():
            result.update({f"{name}_{key}": value for key, value in usage.items()})
        for name in ("outer", "plan", "executor"):
            result[f"{name}_calls"] = self.phases.get(name, {}).get("calls", 0)
            result[f"{name}_tokens"] = self.phases.get(name, {}).get("tokens", 0)
        return result

    @contextmanager
    def phase(self, name: str):
        """Account one model invocation, including malformed outputs, failures and cancellation."""
        if name not in {"outer", "plan", "executor"}:
            raise ValueError("Model phases are limited to outer, plan and executor")
        if self.active_phase is not None:
            raise RuntimeError("Model accounting phases cannot overlap")
        self.active_phase, self._start = name, (self.calls, self.tokens)
        outcome = "returned"
        try:
            yield
        except BaseException as exc:
            outcome = type(exc).__name__
            raise
        finally:
            usage = self.phases.setdefault(name, {"calls": 0, "tokens": 0})
            calls, tokens = self.calls - self._start[0], self.tokens - self._start[1]
            usage["calls"] += calls
            usage["tokens"] += tokens
            self.active_phase = None
            self.record(
                "model_call",
                phase=name,
                calls=calls,
                tokens=tokens,
                outcome=outcome,
                usage=self.summary(),
            )

    def role_usage(self, name: str) -> tuple[str, int, int]:
        """Return usage for one of the three ReAct layers without legacy aliases."""
        roles = {"outer", "plan", "executor"}
        if name not in roles:
            raise ValueError(f"Unknown ReAct budget role: {name}")
        calls = self.phases.get(name, {}).get("calls", 0)
        tokens = self.phases.get(name, {}).get("tokens", 0)
        if self.active_phase == name:
            calls += self.calls - self._start[0]
            tokens += self.tokens - self._start[1]
        return name, calls, tokens

    def remaining(self, settings: Settings) -> int | None:
        """Return no quota when enforcement is disabled; otherwise check global and role limits."""
        if not settings.enforce_model_budget:
            return None
        if self.calls >= settings.max_model_calls or self.tokens >= settings.max_tokens:
            raise ModelFailure("Model call or token budget exhausted.")
        remaining = settings.max_tokens - self.tokens
        if self.active_phase:
            name, calls, tokens = self.role_usage(self.active_phase)
            if calls >= getattr(settings, f"max_{name}_calls") or tokens >= getattr(
                settings, f"max_{name}_tokens"
            ):
                raise ExecutionFailure(
                    "phase_budget_exhausted", f"{name} model budget exhausted."
                )
            remaining = min(remaining, getattr(settings, f"max_{name}_tokens") - tokens)
        return remaining


# Maximum raw bytes read from a non-200 error response for private diagnostics.
_ERROR_BODY_READ_LIMIT = 2048
# Maximum characters stored in private audit / server logs for an upstream HTTP error detail.
_ERROR_DETAIL_LIMIT = 300
# ANSI CSI/OSC terminal escape sequences stripped before writing upstream errors to server logs.
_ANSI_ESCAPE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]")


def _sanitize_error_body(raw: bytes, secret: str) -> str:
    """Extract a short, credential-free, control-character-free summary from an upstream non-200 body."""
    text = raw.decode("utf-8", errors="replace").strip()
    if not text:
        return ""
    detail = text
    try:
        parsed = json.loads(text)
    except ValueError:
        parsed = None
    if isinstance(parsed, dict):
        err = parsed.get("error")
        if isinstance(err, dict):
            parts = [str(err[k]).strip() for k in ("type", "code", "message") if err.get(k)]
            if parts:
                detail = " | ".join(parts)
        elif isinstance(err, str) and err.strip():
            detail = err.strip()
        elif isinstance(parsed.get("message"), str) and parsed["message"].strip():
            detail = parsed["message"].strip()
    detail = _ANSI_ESCAPE.sub("", detail)
    detail = "".join(
        " " if ch in "\r\n\t" else ch
        for ch in detail
        if ch in "\r\n\t" or (ord(ch) >= 0x20 and not 0x7F <= ord(ch) <= 0x9F)
    )
    detail = " ".join(detail.split())
    if secret:
        detail = detail.replace(secret, "[redacted]")
    return detail[:_ERROR_DETAIL_LIMIT]


class Provider:
    """Cancellation closes the active HTTP request; no hidden retry extends the runtime budget."""

    def __init__(
        self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        """Allow tests to inject an offline transport, never credentials supplied by API users."""
        self.settings = settings
        self.transport = transport
        # Track pooled clients per event loop so switching loops never orphans an earlier loop's client.
        self._clients: WeakKeyDictionary[asyncio.AbstractEventLoop, httpx.AsyncClient] = WeakKeyDictionary()

    @property
    def _client(self) -> httpx.AsyncClient | None:
        """Return the pooled client bound to the current running event loop, if any."""
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return None
        return self._clients.get(loop)

    def _get_client(self) -> httpx.AsyncClient:
        """Reuse one pooled HTTPX client per event loop to avoid repeating TLS handshakes."""
        loop = asyncio.get_running_loop()
        client = self._clients.get(loop)
        if client is not None and not client.is_closed:
            return client
        client = httpx.AsyncClient(transport=self.transport, follow_redirects=False)
        self._clients[loop] = client
        return client

    async def close(self) -> None:
        """Close this loop's pooled client and schedule cleanup on any other still-running loops."""
        current = asyncio.get_running_loop()
        client = self._clients.pop(current, None)
        if client is not None and not client.is_closed:
            await client.aclose()
        for loop, other in list(self._clients.items()):
            if loop.is_closed() or other.is_closed:
                self._clients.pop(loop, None)
            elif loop.is_running():
                self._clients.pop(loop, None)
                loop.call_soon_threadsafe(loop.create_task, other.aclose())

    async def ask(
        self,
        output: type[Output],
        system: str,
        prompt: str,
        budget: Budget,
        *,
        images: list[Path] | None = None,
        vision: bool = False,
    ) -> Output:
        """Run one independent structured model request without reading ReAct history."""
        content = [
            {"type": "text", "text": prompt},
            *_image_content(images or [], label="Review"),
        ]
        body = {
            "messages": [
                {
                    "role": "system",
                    "content": system
                    + "\nTransparent pixels in supplied images are composited onto neutral #808080 gray solely for inspection. This inspection gray is not template content and must not be recreated. Stored frames retain their original alpha."
                    + "\nReturn one JSON object matching this JSON Schema, without Markdown:\n"
                    + json.dumps(output.model_json_schema(), ensure_ascii=False),
                },
                {"role": "user", "content": content},
            ],
            "response_format": {"type": "json_object"},
        }
        message = await self._request(body, budget, vision=vision)
        try:
            result = output.model_validate_json(message["content"])
        except (ValidationError, KeyError, TypeError) as exc:
            raise ModelContractFailure(
                "Model response violated the requested output contract."
            ) from exc
        return result

    async def turn(
        self,
        system: str,
        context: Conversation,
        tools: list[dict],
        budget: Budget,
        *,
        images: list[Path] | None = None,
        detail: str = "high",
        data: str | None = None,
    ) -> AssistantMessage:
        """Request real function calls with bounded recent conversation; never accept model tool results.

        ``data`` (the host's current snapshot) is sent after the window instead of inside ``system``, so the
        system prompt and the window stay the same prefix from one turn to the next; ``detail`` is the image detail this layer needs.
        """
        body = {
            "messages": [{"role": "system", "content": system}, *context.messages()],
            "tools": tools,
            "tool_choice": "auto",
        }
        if data is not None:
            body["messages"].append({"role": "user", "content": data})
        if len(json.dumps(body, ensure_ascii=False).encode()) > 512_000:
            raise ModelFailure(
                "Model task snapshot and window exceed the context budget."
            )
        if images:
            body["messages"].append(image_message(
                "The images after this text, in order: the user's reference images when the snapshot has user_intent, one-to-one and in order with user_intent.reference_images (each entry's source and meaning say whether it came with the original request, with the current instruction, or as the answer to a numbered clarification), then the candidate frames when the snapshot lists candidate_frames: observations, not new user requirements. Interpret only the requested Sprite appearance, not application chrome or scenery.",
                images,
            ))
        expand_image_paths(body["messages"], detail)
        # Trim whole old exchanges only in this request, preserving the latest exchange and image mapping.
        groups = context.groups
        dropped = context.pinned
        head = 1 + sum(len(group) for group in groups[:dropped])
        reserve = min(512, self.settings.max_output_tokens)
        remaining = budget.remaining(self.settings)
        while (
            remaining is not None
            and request_cost(body)[0] + reserve > remaining
            and dropped < len(groups) - 1
        ):
            del body["messages"][head : head + len(groups[dropped])]
            dropped += 1
        if dropped > context.pinned:
            budget.record(
                "context_trimmed", phase=budget.active_phase, dropped_groups=dropped - context.pinned
            )
        message = await self._request(body, budget, tools=True)
        try:
            # DeepSeek includes a streaming-style index even in non-streaming tool responses.
            # It is transport metadata, not an action argument or host observation.
            normalized = {
                key: message[key]
                for key in ("role", "content", "tool_calls")
                if key in message and not (key == "tool_calls" and message[key] is None)
            }
            if isinstance(normalized.get("tool_calls"), list):
                normalized["tool_calls"] = [
                    {key: value for key, value in call.items() if key != "index"}
                    if isinstance(call, dict)
                    else call
                    for call in normalized["tool_calls"]
                ]
            return AssistantMessage.model_validate(normalized)
        except ValidationError as exc:
            raise ModelContractFailure(
                "Model returned an invalid tool-call contract."
            ) from exc

    async def _retrying_stream(self, base, key, body, settings, budget) -> dict:
        """Send one request, waiting and retrying transient failures.

        A network blip, a timeout or a throttled or unavailable upstream must not
        end the task: each attempt stays bounded by the model timeout, the wait
        doubles up to a cap, and every retry is recorded in the private audit. The
        wait is an ordinary sleep, so cancelling the job still stops it promptly.
        """
        attempt = 0
        while True:
            attempt += 1
            try:
                return await self._stream_once(base, key, body, settings, budget)
            except RetryableRequest as exc:
                if attempt > settings.model_retries:
                    raise ModelFailure(str(exc)) from exc.cause
                delay = min(
                    settings.model_retry_delay_seconds * 2 ** (attempt - 1),
                    _MAX_RETRY_DELAY_SECONDS,
                )
                budget.record(
                    "model_retry",
                    phase=budget.active_phase,
                    attempt=attempt,
                    delay_seconds=delay,
                    reason=str(exc)[:200],
                )
                await asyncio.sleep(delay)

    async def _stream_once(self, base, key, body, settings, budget) -> dict:
        """Send one streaming request and return its payload.

        Transport failures, timeouts and retryable upstream statuses raise
        ``RetryableRequest`` so the caller may wait and try again. A stream that
        breaks mid-response keeps its own meaning, because those failures include
        deterministic size limits that another attempt cannot fix.
        """
        received_bytes = False

        def record_response(event, **data):
            """Keep the audit unchanged and stop retries once any response bytes arrived."""
            nonlocal received_bytes
            if event == "model_response_first_bytes":
                received_bytes = True
            budget.record(event, **data)

        try:
            client = self._get_client()
            async with client.stream(
                "POST",
                base.rstrip("/") + "/chat/completions",
                headers={"Authorization": "Bearer " + key.get_secret_value()},
                json=body,
                timeout=settings.model_timeout_seconds,
            ) as response:
                if response.status_code != 200:
                    raw = bytearray()
                    async for chunk in response.aiter_bytes():
                        remaining_bytes = _ERROR_BODY_READ_LIMIT - len(raw)
                        if remaining_bytes <= 0:
                            break
                        raw.extend(chunk[:remaining_bytes])
                        if len(raw) >= _ERROR_BODY_READ_LIMIT:
                            break
                    detail = _sanitize_error_body(bytes(raw), key.get_secret_value())
                    budget.record(
                        "model_http_error",
                        phase=budget.active_phase,
                        status_code=response.status_code,
                        model=body.get("model"),
                        detail=detail,
                    )
                    logging.getLogger("uvicorn.error").warning(
                        "Model endpoint HTTP %s model=%s detail=%s",
                        response.status_code,
                        body.get("model"),
                        detail,
                    )
                    message = (
                        f"Model endpoint returned HTTP {response.status_code}; "
                        "check server model configuration or retry later."
                    )
                    if response.status_code in _RETRYABLE_STATUS:
                        raise RetryableRequest(message)
                    raise ModelFailure(message)
                return await read_completion(response, record_response)
        except (httpx.UnsupportedProtocol, httpx.LocalProtocolError, httpx.InvalidURL) as exc:
            raise ModelFailure("Model endpoint configuration is invalid.") from exc
        except httpx.TimeoutException as exc:
            if received_bytes:
                raise ModelFailure("Model request timed out.") from exc
            raise RetryableRequest("Model request timed out.", exc) from exc
        except httpx.TransportError as exc:
            if received_bytes:
                raise ModelFailure("Model stream disconnected before completion; no partial output was accepted.") from exc
            raise RetryableRequest("Model endpoint is unreachable.", exc) from exc
        except httpx.HTTPError as exc:
            raise ModelFailure("Model response could not be read.") from exc
        except StreamFailure as exc:
            if exc.retryable:
                raise RetryableRequest(str(exc), exc) from exc
            raise ModelFailure(str(exc)) from exc

    async def _request(
        self, body: dict, budget: Budget, *, vision: bool = False, tools: bool = False
    ) -> dict:
        """Share transport limits and token accounting across structured ReAct turns."""
        settings = self.settings
        remaining = budget.remaining(settings)
        base = (
            (settings.vision_base_url or settings.actor_base_url)
            if vision
            else settings.actor_base_url
        )
        model = settings.vision_model if vision else settings.actor_model
        key = (
            (settings.vision_api_key or settings.actor_api_key)
            if vision
            else settings.actor_api_key
        )
        if not model or not key.get_secret_value():
            raise ModelFailure(
                "Configure server model and vision credentials before submitting work."
            )
        body = dict(
            body,
            model=model,
            stream=True,
            stream_options={"include_usage": True},
        )
        estimated, image_count, text_bytes = request_cost(body)
        output_limit = (
            settings.max_output_tokens
            if remaining is None
            else min(settings.max_output_tokens, remaining - estimated)
        )
        budget.record(
            "model_request",
            phase=budget.active_phase,
            estimated_input_tokens=estimated,
            image_count=image_count,
            text_bytes=text_bytes,
            remaining_tokens=remaining,
            max_output_tokens=max(0, output_limit),
            stream=True,
            timeout_seconds=settings.model_timeout_seconds,
        )
        if remaining is not None and output_limit < min(
            512, settings.max_output_tokens
        ):
            raise ExecutionFailure(
                "input_budget_exhausted",
                "Insufficient model budget for estimated input and a useful response; no request sent.",
            )
        body["max_tokens"] = output_limit
        if len(json.dumps(body, ensure_ascii=False).encode()) > _REQUEST_BYTE_LIMIT:
            raise ModelFailure("Model request exceeds the context size limit.")
        if settings.disable_thinking:
            body["thinking"] = {"type": "disabled"}
        budget.calls += 1
        try:
            payload = await self._retrying_stream(base, key, body, settings, budget)
            if not isinstance(payload, dict):
                raise ValueError("Expected a completion object")
            token_detail = payload.get("usage")
            token_detail = token_detail if isinstance(token_detail, dict) else {}
            usage = token_detail.get("total_tokens")
            if not isinstance(usage, int) or isinstance(usage, bool) or usage < 0:
                if settings.enforce_model_budget:
                    raise ModelFailure(
                        "Model endpoint omitted valid token usage; budget cannot be verified."
                    )
                usage = None
            if usage is not None:
                budget.tokens += usage

            def valid_usage(name):
                """Optional provider breakdown improves diagnostics without inventing missing input/output counts."""
                value = token_detail.get(name)
                return value if type(value) is int and value >= 0 else None

            # DeepSeek reports prompt_cache_hit_tokens; OpenAI-compatible services prompt_tokens_details.cached_tokens.
            details = token_detail.get("prompt_tokens_details")
            nested = details.get("cached_tokens") if isinstance(details, dict) else None
            cached = valid_usage("prompt_cache_hit_tokens")
            cached = cached if cached is not None else nested if type(nested) is int and nested >= 0 else None
            if cached is not None:
                budget.cached_tokens = (budget.cached_tokens or 0) + cached
            budget.record(
                "model_usage",
                phase=budget.active_phase,
                total_tokens=usage,
                input_tokens=valid_usage("prompt_tokens"),
                cached_input_tokens=cached,
                output_tokens=valid_usage("completion_tokens"),
                estimated_input_tokens=estimated,
                image_count=image_count,
            )
            if settings.enforce_model_budget and budget.tokens > settings.max_tokens:
                raise ModelFailure("Model token budget exhausted.")
            if settings.enforce_model_budget and budget.active_phase:
                name, _calls, used = budget.role_usage(budget.active_phase)
                if used > getattr(settings, f"max_{name}_tokens"):
                    raise ExecutionFailure(
                        "phase_budget_exhausted",
                        f"{name} model token budget exhausted.",
                    )
            choices = payload["choices"]
            if not isinstance(choices, list) or len(choices) != 1 or not isinstance(choices[0], dict):
                raise ValueError("Expected exactly one completion choice")
            choice = choices[0]
            if choice.get("finish_reason") not in (
                {"stop", "tool_calls"} if tools else {"stop"}
            ):
                raise ModelFailure(
                    "Model output did not finish normally; no partial artifact was accepted."
                )
            message = choice["message"]
            if not isinstance(message, dict):
                raise ValueError("Expected an assistant message object")
            if message.get("role") != "assistant":
                raise ModelFailure("Model returned a non-assistant message.")
            return message
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise ModelContractFailure(
                "Model returned invalid JSON or violated the requested output contract."
            ) from exc
