"""Unified routing, recovery and progress regressions using real workspace tools and scripted model turns.

Run: uv run --locked --project server pytest server/tests/test_remotion_agent_layers.py.
Rendering is stubbed; completion evidence and cache-window tests also live in test_remotion_free_effects.py.
"""
import asyncio
import json

import pytest

from server.remotion_templates.agent import Layer
from server.remotion_templates.context import AssistantMessage
from server.remotion_templates.planning import PlanAction, default_plan
from server.remotion_templates.provider import ExecutionFailure
from server.remotion_templates.tools.contracts import CheckResult, EffectProblem
from server.remotion_templates.tools.registry import ToolFault
from server.remotion_templates.tools.workspace import CODE, MANIFEST, starter_files
from .test_remotion_free_effects import ScriptEnd, call, free_run, needs_bundler, passing_report, report


def delegate():
    """Start the host's single workspace step."""
    return call("outer", "tools_plan_execute", {"action": "delegate", "reason": "做出字效"})


@needs_bundler
def test_delegation_builds_and_saves_without_waking_plan(monkeypatch, tmp_path):
    """默认新建只走工作区步骤，保存并回看后由宿主发布。"""
    run, harness, budget = free_run(monkeypatch, tmp_path, [delegate(), call("save", "effect_save", {}), report("done", summary="已完成")])
    result = asyncio.run(run.plan_execute())
    assert harness.published == [result["published"]]
    assert harness.roles == ["outer", "executor", "executor"]
    assert [step.id for step in run.state.plan.steps] == ["build"]
    assert budget.reply["summary"] == "已完成"


@needs_bundler
def test_plan_can_design_multiple_steps(monkeypatch, tmp_path):
    """自定计划先检查源码，再保存；已完成步骤通过宿主产出传递。"""
    steps = [
        {"id": "draw", "goal": "画出效果", "tool_modules": ["workspace"], "done_when": "检查通过"},
        {"id": "save", "goal": "保存效果", "tool_modules": ["effect"], "input_refs": ["steps.draw.outputs.effect"], "done_when": "保存并回看"},
    ]
    run, harness, _ = free_run(monkeypatch, tmp_path, [
        call("outer", "tools_plan_execute", {"action": "plan"}),
        call("plan", "tools_plan_execute", {"action": "update_plan", "plan": {"goal": "完成", "steps": steps}}),
        call("check", "validate_check", {}), report("drawn", summary="绘制已检查"),
        call("save", "effect_save", {}), report("saved"),
    ])
    result = asyncio.run(run.plan_execute())
    assert harness.published == [result["published"]]
    assert run.state.completed["draw"]["summary"] == "绘制已检查"
    assert harness.roles.count("plan") == 1


@needs_bundler
def test_missing_save_is_correctable(monkeypatch, tmp_path):
    """空口完成不能跳过保存；纠正后同一任务继续成功。"""
    run, harness, _ = free_run(monkeypatch, tmp_path, [delegate(), report("too-soon"), call("save", "effect_save", {}), report("done")])
    result = asyncio.run(run.plan_execute())
    assert "no effect_save succeeded" in json.dumps(harness.windows, ensure_ascii=False)
    assert harness.published == [result["published"]]


@needs_bundler
def test_blocked_step_can_resume(monkeypatch, tmp_path):
    """受阻步骤交给 Plan，continue 后保留工作区并完成。"""
    run, harness, _ = free_run(monkeypatch, tmp_path, [delegate(), report("blocked", status="blocked"),
        call("resume", "tools_plan_execute", {"action": "continue"}), call("save", "effect_save", {}), report("done")])
    asyncio.run(run.plan_execute())
    assert harness.roles == ["outer", "executor", "plan", "executor", "executor"]
    assert len(harness.published) == 1


@pytest.mark.parametrize("payload", [{"action": "answer", "answer": "可以"}, {"action": "ask", "questions": ["需要哪一种效果？"]}])
def test_outer_dialogue_before_building(monkeypatch, tmp_path, payload):
    """问答与真正的澄清不生成版本。"""
    run, harness, _ = free_run(monkeypatch, tmp_path, [call("reply", "tools_plan_execute", payload)])
    result = asyncio.run(run.plan_execute())
    field = "answer" if payload["action"] == "answer" else "questions"
    assert getattr(result, field) == payload[field]
    assert not harness.published


def test_executor_question_routes_to_outer(monkeypatch, tmp_path):
    """尚未保存时，执行层无法消除的歧义由 Outer 提问。"""
    run, harness, _ = free_run(monkeypatch, tmp_path, [delegate(), report("ask", status="needs_input", questions=["哪张参考图？"]),
        call("relay", "tools_plan_execute", {"action": "ask", "questions": ["哪张参考图？"]})])
    assert asyncio.run(run.plan_execute()).questions == ["哪张参考图？"]
    assert harness.roles == ["outer", "executor", "outer"]


@pytest.mark.parametrize("old_tool", ["preset_create", "preset_modify", "sprite_compose", "sprite_create"])
def test_retired_tools_never_execute(monkeypatch, tmp_path, old_tool):
    """旧工具不能通过名称直接执行，也不标记生成已开始。"""
    run, harness, _ = free_run(monkeypatch, tmp_path, [delegate(), call("old", old_tool, {})])
    with pytest.raises(ScriptEnd):
        asyncio.run(run.plan_execute())
    assert "Unknown or out-of-scope tool" in run.session.feedback[0]
    assert not run.generation_started and not harness.published
    assert old_tool not in {tool["function"]["name"] for tool in harness.tools[-1]}


@pytest.mark.parametrize("read", [False, True])
def test_no_progress_is_bounded(monkeypatch, tmp_path, read):
    """无效回复与重复读取均受无进展保护；新的调用 ID 不算新观察。"""
    replies = [call(str(i), "workspace_read", {"path": CODE}) if read else AssistantMessage(content="finished") for i in range(6)]
    run, harness, _ = free_run(monkeypatch, tmp_path, [delegate(), *replies])
    harness.settings.enforce_no_progress = True
    harness.settings.max_no_progress_turns = 3
    with pytest.raises(ExecutionFailure):
        asyncio.run(run.plan_execute())
    assert not harness.published


def test_executor_cannot_control_plan(monkeypatch, tmp_path):
    """执行层不能越层控制计划。"""
    run, harness, _ = free_run(monkeypatch, tmp_path, [delegate(), call("wrong", "tools_plan_execute", {"action": "complete"})])
    with pytest.raises(ScriptEnd):
        asyncio.run(run.plan_execute())
    assert run.layer is Layer.EXECUTOR and not harness.published
    assert "Available tools:" in run.session.feedback[0]


@needs_bundler
def test_repaired_arguments_are_audited_and_execute(monkeypatch, tmp_path):
    """保留多余闭括号的真实循环回归：修复后执行保存，并记录丢弃的字符。"""
    trailing = call("save", "effect_save", {})
    trailing.tool_calls[0].function.arguments = "{}}"
    run, harness, budget = free_run(monkeypatch, tmp_path, [delegate(), trailing, report("done")])
    budget.audit_path = tmp_path / "audit.jsonl"
    asyncio.run(run.plan_execute())
    events = [json.loads(line) for line in budget.audit_path.read_text().splitlines()]
    assert [item["dropped"] for item in events if item["event"] == "tool_arguments_repaired"] == ["}"]
    assert len(harness.published) == 1


def test_curly_quoted_protocol_json_remains_understood(monkeypatch, tmp_path):
    """中文弯引号协议回复仍能解析为问答，不发布候选。"""
    run, harness, _ = free_run(monkeypatch, tmp_path, [AssistantMessage(content="{“answer”:“可以制作暖色调滤镜。”}")])
    assert asyncio.run(run.plan_execute()).answer == "可以制作暖色调滤镜。"
    assert not harness.published


@pytest.mark.parametrize("earlier_success", [False, True])
def test_failed_generation_preserves_previous_generation_state(monkeypatch, tmp_path, earlier_success):
    """首次写入失败仍可解释问题，已有成功写入时失败不能解除交付要求。"""
    run, _, _ = free_run(monkeypatch, tmp_path, [])
    run.state.control(PlanAction(action="update_plan", plan=default_plan(edit=False)))
    run.layer = Layer.EXECUTOR
    args = {"path": CODE, "content": "export default function Effect(){return null}"}
    if earlier_success:
        asyncio.run(run._handle_layer_tools(call("ok", "workspace_write", args)))

    async def fail(*_args):
        """Simulate a failure before any workspace mutation."""
        raise ToolFault("INVALID_ARGUMENT", "Invalid file")

    monkeypatch.setattr(run.session, "execute", fail)
    asyncio.run(run._handle_layer_tools(call("failed", "workspace_write", args)))
    assert run.generation_started is earlier_success
    run.layer = Layer.OUTER
    result = asyncio.run(run._handle_layer_tools(call("answer", "tools_plan_execute", {"action": "answer", "answer": "写入失败"})))
    if earlier_success:
        assert result is None and "an ordinary answer cannot replace it" in run.session.feedback[0]
    else:
        assert result.answer == "写入失败"


@pytest.mark.parametrize("action", ["continue", "update_plan"])
def test_repeated_valid_handoffs_do_not_fake_progress(monkeypatch, tmp_path, action):
    """合法交接、说明变化及计划版本递增不能掩盖连续无进展。"""
    responses = [delegate()]
    for index in range(12):
        arguments = {"action": action, "reason": str(index)}
        if action == "update_plan":
            arguments["plan"] = {"goal": f"revised wording {index}", "steps": [{"id": "inspect", "goal": "inspect", "tool_modules": ["tools"], "done_when": "observed"}]}
        responses += [report(f"blocked-{index}", "blocked", str(index)), call(f"retry-{index}", "tools_plan_execute", arguments)]
    run, harness, _ = free_run(monkeypatch, tmp_path, responses)
    harness.settings.enforce_no_progress = True
    run.state.max_tooluse = 40
    with pytest.raises(ExecutionFailure) as stopped:
        asyncio.run(run.plan_execute())
    assert stopped.value.code == "no_progress" and run.stalled_turns == 6
    assert run.state.calls < run.state.total_limit


def test_policy_locations_do_not_create_new_evidence(monkeypatch, tmp_path):
    """同一条能力违规换了行列仍是相同观察，真正不同的违规才算新证据。"""
    run, _, _ = free_run(monkeypatch, tmp_path, [])
    def refusal(capability, line):
        """A located policy error from the shared validation gate."""
        return {"code": "CODE_VALIDATION_FAILED", "message": f"Unsupported capability: {capability} (line {line}, column 7)"}
    key = run._receipt_key("error:effect_save", refusal("fetch", 5))
    assert run._receipt_key("error:effect_save", refusal("fetch", 9)) == key
    assert run._receipt_key("error:effect_save", refusal("eval", 5)) != key


def test_no_progress_counts_rounds_instead_of_calls(monkeypatch, tmp_path):
    """同轮四个相同调用只算一轮空转，首轮新观察不被该轮后续重复调用抹掉。"""
    responses = [delegate(), *[AssistantMessage(tool_calls=[
        call(f"inspect-{turn}-{index}", "tools_inspect", {"tool_name": "effect.save"}).tool_calls[0]
        for index in range(4)
    ]) for turn in range(10)]]
    run, harness, _ = free_run(monkeypatch, tmp_path, responses)
    harness.settings.enforce_no_progress = True
    run.state.max_tooluse = 40
    with pytest.raises(ExecutionFailure) as stopped:
        asyncio.run(run.plan_execute())
    assert stopped.value.code == "no_progress" and run.stalled_turns == 6
    assert harness.roles.count("executor") == 7


@needs_bundler
def test_same_jump_across_checks_and_saves_stops_after_distinct_rounds(monkeypatch, tmp_path):
    """检查与保存合批只计一轮，像素数和附带问题变化不能掩盖同一行反复跳动。"""
    run, harness, budget = free_run(monkeypatch, tmp_path, [
        delegate(),
        AssistantMessage(tool_calls=[call("check1", "validate_check", {}).tool_calls[0], call("save1", "effect_save", {}).tool_calls[0]]),
        call("check2", "validate_check", {}), call("save3", "effect_save", {}),
    ])
    harness.settings.enforce_no_progress = True
    harness.settings.max_no_progress_turns = 3
    rounds = []
    budget.on_round = rounds.append
    distances = iter([128, 128, 90, 103])

    async def jumping(draft, notes, capture=None):
        """同一处跳动，第二轮还存在一个独立问题。"""
        distance = next(distances)
        problems = [EffectProblem(
            check="text_fit",
            message=f"When line 3 of the default text appears (lineStartFrames [0,37,74]), line 2 jumps {distance}px between frames 73 and 74.",
        )]
        if distance == 90:
            problems.append(EffectProblem(check="effect_contract", message="missing keyword"))
        return problems, None

    monkeypatch.setattr(run.session, "_gate", jumping)
    with pytest.raises(ExecutionFailure) as stopped:
        asyncio.run(run.plan_execute())
    assert stopped.value.code == "no_progress" and "累计出现 3 轮" in str(stopped.value)
    assert harness.roles == ["outer", "executor", "executor", "executor"]
    assert "line 2 jumps 103px" in rounds[-1]["calls"][0]["detail"]
    assert not harness.published and not run.session.latest_sprite_id


@needs_bundler
def test_unavailable_validator_counts_across_checks_and_saves(monkeypatch, tmp_path):
    """校验器不可用时没有 problems 清单，检查和保存报告的同一错误仍应触发停止。"""
    run, harness, _ = free_run(monkeypatch, tmp_path, [
        delegate(), call("check", "validate_check", {}), call("save", "effect_save", {}),
    ])
    harness.settings.enforce_no_progress = True
    harness.settings.max_no_progress_turns = 2

    async def unavailable(component):
        """模拟校验器启动失败，工具只返回错误码与说明。"""
        raise ToolFault("VALIDATION_UNAVAILABLE", "The isolated TypeScript validator is unavailable.")

    monkeypatch.setattr(run.session, "validate_code", unavailable)
    with pytest.raises(ExecutionFailure) as stopped:
        asyncio.run(run.plan_execute())
    assert stopped.value.code == "no_progress"
    assert harness.roles == ["outer", "executor", "executor"]
    assert run.round_calls[-1]["error_code"] == "VALIDATION_UNAVAILABLE"
    assert not harness.published


def test_workspace_changes_do_not_reset_repeated_manifest_failures(monkeypatch, tmp_path):
    """工作区行数一直变化，但四行任务反复提交两行清单，跨批次也必须停止。"""
    manifest = starter_files("text", {"two_tier"}, "Noto Sans CJK SC")[MANIFEST]
    responses = [delegate()]
    for index in range(6):
        write = call(f"write-{index}", "workspace_write", {"path": MANIFEST, "content": manifest + "\n" * index})
        check = call(f"gate-{index}", "validate_check" if index % 2 == 0 else "effect_save", {})
        responses.append(AssistantMessage(tool_calls=[write.tool_calls[0], check.tool_calls[0]]))
    run, harness, _ = free_run(monkeypatch, tmp_path, responses, intent={"original_request": {"description": "四行标题", "line_count": 4}})
    harness.settings.enforce_no_progress = True
    with pytest.raises(ExecutionFailure) as stopped:
        asyncio.run(run.plan_execute())
    assert stopped.value.code == "no_progress"
    assert harness.roles.count("executor") == 6 and run.state.batches > 1
    assert "4 physical lines" in run.round_calls[-1]["detail"]
    assert not harness.published


@needs_bundler
@pytest.mark.parametrize("success", ["validate_check", "effect_save"])
def test_different_validation_problems_and_passing_gate_allow_recovery(monkeypatch, tmp_path, success):
    """不同问题分别计数，检查或保存通过后再遇到旧问题，仍能修复并发布。"""
    run, harness, _ = free_run(monkeypatch, tmp_path, [
        delegate(), call("first", "validate_check", {}), call("second", "validate_check", {}),
        call("passed", success, {}), call("again", "validate_check", {}), call("save", "effect_save", {}), report("done"),
    ])
    harness.settings.enforce_no_progress = True
    harness.settings.max_no_progress_turns = 2
    measurements = iter([(1, 32), (2, 32), None, (1, 36), None])
    gate = run.session._gate

    async def transient(draft, notes, capture=None):
        """按顺序模拟不同物理行的跳动和通过的门禁。"""
        measurement = next(measurements)
        if measurement is None:
            return await gate(draft, notes, capture)
        line, distance = measurement
        return [EffectProblem(check="text_fit", message=f"line {line} jumps {distance}px between frames 73 and 74.")], None

    monkeypatch.setattr(run.session, "_gate", transient)
    result = asyncio.run(run.plan_execute())
    assert harness.published == [result["published"]]


@needs_bundler
def test_skipped_render_stages_do_not_count_as_repeated_failures(monkeypatch, tmp_path):
    """默认挂载两次因不同原因失败，未执行的后续阶段不能阻止第三轮修复并保存。"""
    run, harness, _ = free_run(monkeypatch, tmp_path, [
        delegate(), call("check", "validate_check", {}), call("save", "effect_save", {}),
        call("fixed", "effect_save", {}), report("done"),
    ])
    harness.settings.enforce_no_progress = True
    harness.settings.max_no_progress_turns = 2
    render = run.session.validate_render
    errors = iter(["missing colors", "missing sizes"])

    async def mounting(request, **options):
        """重现 worker 在默认挂载失败后附加相同 not_run 回执的行为。"""
        error = next(errors, None)
        if error is None:
            return await render(request, **options)
        return passing_report().model_copy(update={"passed": False, "checks": [
            CheckResult(name="default_render", status="failed", message=error),
            CheckResult(name="configured_render", status="not_run", message="Default render failed."),
        ]})

    monkeypatch.setattr(run.session, "validate_render", mounting)
    result = asyncio.run(run.plan_execute())
    assert harness.published == [result["published"]]


@needs_bundler
def test_recurring_contract_failure_survives_another_probe_being_fixed(monkeypatch, tmp_path):
    """关键词和字号首轮同时出错，修好字号后仍应累计关键词失败并在第二轮停止。"""
    run, harness, _ = free_run(monkeypatch, tmp_path, [
        delegate(), call("check", "validate_check", {}), call("save", "effect_save", {}),
    ])
    harness.settings.enforce_no_progress = True
    harness.settings.max_no_progress_turns = 2
    messages = iter(["missing keyword\nfixed font size", "missing keyword"])

    async def failing_contract(request, **options):
        """一个 effect_contract 检查按行列出所有未通过的探针。"""
        return passing_report().model_copy(update={"passed": False, "checks": [
            CheckResult(name="effect_contract", status="failed", message=next(messages)),
        ]})

    monkeypatch.setattr(run.session, "validate_render", failing_contract)
    with pytest.raises(ExecutionFailure) as stopped:
        asyncio.run(run.plan_execute())
    assert stopped.value.code == "no_progress" and harness.roles.count("executor") == 2
    assert "missing keyword" in run.round_calls[-1]["detail"] and not harness.published
