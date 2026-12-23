/** Remotion 工作区行为测试：真实表单、HTTP 协议、草稿验收、会话隔离与复制；执行 bun run test。 */
import { expect, spyOn, test } from "bun:test";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { Toaster } from "@/components/ui/sonner";
import { RemotionWorkspace } from "@/features/remotion_templates/RemotionWorkspace";
import { backgroundUrl, validValue } from "@/features/remotion_templates/model";
import * as local from "@/features/remotion_templates/localSessions";
import type { Job, Values } from "@/features/remotion_templates/model";
import { fetchMock } from "./setup";
import { remotionJob, remotionVersion } from "./remotion-fixtures";

import { latestCopy, latestCode } from "./remotion-version-helpers";
import { remotionServer as server } from "./remotion-server";

/** 字号滑块步长 0.1，PageUp 每次增加 10 步即 1 号；每次按键都会提交一次变化，模拟拖动后松手。 */
function slideFontSize(points: number) {
  const slider = screen.getByRole("slider", { name: "字号滑块" });
  for (let index = 0; index < points; index += 1)
    fireEvent.keyDown(slider, { key: "PageUp" });
}

// 首次消息请求尚未返回、没有播放器时，只锁定操作，不显示预览渲染遮罩。
test("消息等待不冒充预览渲染", async () => {
  server((path) =>
    path === "/works" ? new Promise<Response>(() => {}) : undefined,
  );
  await act(async () => {
    render(<RemotionWorkspace />);
  });
  fireEvent.change(screen.getByRole("textbox", { name: "字效描述" }), {
    target: { value: "你能做什么？" },
  });
  fireEvent.submit(
    screen.getByRole("button", { name: "发送" }).closest("form")!,
  );
  expect(screen.queryByTitle("Remotion 字效播放器")).toBeNull();
  expect(screen.queryByText("正在渲染预览…") !== null).toBe(false);
  // 加载器根节点是块级元素，所在容器不能是段落，否则形成 <p><div> 非法嵌套。
  expect(screen.getByText("正在处理…").tagName).not.toBe("P");
  expect(
    screen.getByRole("button", { name: "发送" }).hasAttribute("disabled"),
  ).toBe(true);
});

// 纯问答的运行和 SSE 终态保持原播放器、代码与参数，恢复会话后仍能继续修改。
test("纯问答保留成功预览并恢复历史", async () => {
  const fake = server((path) =>
    path.endsWith("/messages")
      ? Response.json({ ...remotionJob("running"), id: "question-1" })
      : undefined,
  );
  const view = render(<RemotionWorkspace />);
  await generate();
  const iframe = screen.getByTitle<HTMLIFrameElement>("Remotion 字效播放器");
  const src = iframe.src;
  const post = spyOn(iframe.contentWindow!, "postMessage");
  fireEvent.change(screen.getByRole("textbox", { name: "字效描述" }), {
    target: { value: "当前字号是多少？" },
  });
  fireEvent.submit(
    screen.getByRole("button", { name: "发送" }).closest("form")!,
  );
  await waitFor(async () =>
    expect((await local.snapshot("work-1")).job.id).toBe("question-1"),
  );
  await waitFor(() => expect(fake.streams.size).toBe(1));
  expect(screen.queryByText("正在渲染预览…") !== null).toBe(false);
  expect(screen.getByTitle("Remotion 字效播放器")).toBe(iframe);
  expect(iframe.src).toBe(src);
  expect(post.mock.calls).toHaveLength(0);
  fireEvent.change(screen.getByRole("textbox", { name: "字效描述" }), {
    target: { value: "把字号改大" },
  });
  await act(async () =>
    fake.advance({
      ...remotionJob("answered"),
      id: "question-1",
      message: "当前字号是 64px。",
    }),
  );
  await screen.findByText("当前字号是 64px。");
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "发送" }).hasAttribute("disabled"),
    ).toBe(false),
  );
  expect(screen.getByLabelText("字号").hasAttribute("disabled")).toBe(false);
  expect(iframe.src).toBe(src);
  expect(latestCopy().hasAttribute("disabled")).toBe(false);
  view.unmount();
  render(<RemotionWorkspace />);
  await screen.findByText("当前字号是 64px。");
  await previewReady();
  fireEvent.change(screen.getByRole("textbox", { name: "字效描述" }), {
    target: { value: "把字号改大" },
  });
  expect(
    screen.getByRole("button", { name: "发送" }).hasAttribute("disabled"),
  ).toBe(false);
  expect(
    screen.getByTitle<HTMLIFrameElement>("Remotion 字效播放器").src,
  ).toContain("version-1");
});

// 首轮问答没有成功版本也能结束并继续发送，不永久等待一个不存在的播放器。
test("首次问答结束后可继续生成", async () => {
  const fake = server((path) =>
    path === "/works"
      ? Response.json({ work: { id: "work-1" }, job: remotionJob("running") })
      : path.endsWith("/messages")
        ? Response.json({ ...remotionJob(), id: "generation-1" })
        : undefined,
  );
  render(<RemotionWorkspace />);
  fireEvent.change(screen.getByRole("textbox", { name: "字效描述" }), {
    target: { value: "你能做什么？" },
  });
  fireEvent.submit(
    screen.getByRole("button", { name: "发送" }).closest("form")!,
  );
  await waitFor(() => expect(fake.streams.size).toBe(1));
  await act(async () =>
    fake.advance({ ...remotionJob("answered"), message: "可以制作字效。" }),
  );
  await screen.findByText("可以制作字效。");
  expect(screen.queryByTitle("Remotion 字效播放器")).toBeNull();
  expect(screen.queryByText("正在渲染预览…") !== null).toBe(false);
  expect(screen.queryByRole("button", { name: "复制代码" })).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "字效描述" }), {
    target: { value: "制作一个标题" },
  });
  expect(
    screen.getByRole("button", { name: "发送" }).hasAttribute("disabled"),
  ).toBe(false);
  fireEvent.submit(
    screen.getByRole("button", { name: "发送" }).closest("form")!,
  );
  await screen.findByTitle("Remotion 字效播放器");
  await previewReady();
  expect(latestCopy().hasAttribute("disabled")).toBe(false);
});

/** 从输入表单发起首次生成，并等待成功版本的代码进入聊天卡片。 */
async function generate(ready = true) {
  fireEvent.change(screen.getByRole("textbox", { name: "字效描述" }), {
    target: { value: "制作今日灵感标题" },
  });
  fireEvent.submit(
    screen.getByRole("button", { name: "发送" }).closest("form")!,
  );
  await waitFor(() =>
    expect(latestCopy().hasAttribute("disabled")).toBe(false),
  );
  if (ready) await previewReady();
}

/** 模拟隔离播放器首帧确认；Happy DOM 不加载真实 iframe。 */
async function previewReady() {
  const iframe = screen.getByTitle<HTMLIFrameElement>("Remotion 字效播放器");
  await waitFor(() => expect(iframe.src.includes("#")).toBe(true));
  const channel = new URL(iframe.src).hash.slice(1);
  const post = spyOn(iframe.contentWindow!, "postMessage");
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        data: { type: "imv-preview-ready", channel },
      }),
    );
  });
  const requestId = post.mock.calls.at(-1)?.[0].requestId;
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        data: { type: "imv-preview-rendered", channel, requestId },
      }),
    );
  });
  post.mockRestore();
}

// WebKit 经 HTTP 代理访问时会把 URL 片段随请求行发给服务端，服务端把它当成最后一个查询参数的一部分：
// `overlay` 排在最后会变成 `true#…`，被 422 拒绝，预览页只剩一段错误 JSON。
test("预览地址的片段被代理转发时 overlay 仍是布尔值", async () => {
  server();
  render(<RemotionWorkspace />);
  await generate(false);
  const url = new URL(screen.getByTitle<HTMLIFrameElement>("Remotion 字效播放器").src);
  expect(new URLSearchParams(url.search + url.hash).get("overlay")).toBe("true");
});

// 成功版本同时驱动代码、参数与播放器，复制使用带默认值的导出；新增清空整个会话。
test("生成、复制并新增独立会话", async () => {
  server();
  const clipboard = spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  render(
    <>
      <RemotionWorkspace />
      <Toaster />
    </>,
  );
  expect(screen.queryByRole("button", { name: "复制代码" })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "保存资产" }).disabled).toBe(true);
  await generate();
  expect(screen.getByLabelText<HTMLInputElement>("文字").value).toBe(
    "今日灵感",
  );
  expect(screen.getByTitle("Remotion 字效播放器").getAttribute("sandbox")).toBe(
    "allow-scripts",
  );
  const card = screen.getByLabelText("成功版本 V1");
  fireEvent.click(latestCopy());
  const toastText = await screen.findByText("已复制");
  expect(card.contains(toastText)).toBe(false);
  expect(clipboard.mock.calls[0][0]).toContain('return "今日灵感"');
  fireEvent.change(screen.getByRole("textbox", { name: "背景视频直链" }), {
    target: { value: "https://media.test/video.mp4" },
  });
  fireEvent.click(within(screen.getByRole("complementary", { name: "字效历史会话" })).getByRole("button", { name: "新建会话" }));
  expect(
    within(screen.getByRole("log")).queryByText("制作今日灵感标题") === null,
  ).toBe(true);
  expect(screen.queryByTitle("Remotion 字效播放器")).toBeNull();
  expect(screen.getByLabelText<HTMLInputElement>("背景视频直链").value).toBe(
    "",
  );
  expect(screen.queryByRole("button", { name: "复制代码" })).toBeNull();
});

// 场景：顶栏圆形加号可新建对话；历史栏在当前聊天区域内展开，刷新旁的按钮可收起。
test("顶栏新建快捷入口与历史栏收起", async () => {
  server();
  render(<RemotionWorkspace />);
  expect(screen.queryByText("描述想法，预览字效，保留每一次灵感。")).toBeNull();
  const history = screen.getByRole("button", { name: "展开历史" });
  fireEvent.click(history);
  expect(history.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByRole("complementary", { name: "字效历史会话" }).closest("#chat")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "收起历史栏" }));
  expect(history.getAttribute("aria-expanded")).toBe("false");
  await generate();
  fireEvent.click(within(screen.getByRole("heading", { name: "AI 字效" }).closest("header")!).getByRole("button", { name: "新建会话" }));
  expect(screen.queryByTitle("Remotion 字效播放器")).toBeNull();
});

// 澄清答案通过统一 messages 接口绑定提出问题的 job，普通修改不会伪装成答案。
test("澄清问题绑定当前任务，回答后生成成功模板", async () => {
  let body: Record<string, unknown> = {};
  server((path, options) => {
    if (path === "/works")
      return Response.json({
        work: { id: "work-1" },
        job: remotionJob("needs_input"),
      });
    if (path.endsWith("/messages")) {
      body = JSON.parse(String(options?.body));
      return Response.json(remotionJob());
    }
  });
  render(<RemotionWorkspace />);
  fireEvent.change(screen.getByLabelText("字效描述"), {
    target: { value: "帮我制作标题" },
  });
  fireEvent.submit(
    screen.getByRole("button", { name: "发送" }).closest("form")!,
  );
  await screen.findByText("标题写什么？");
  await generate();
  expect(body.reply_to_job_id).toBe("job-1");
  expect(body).not.toHaveProperty("parameters");
});

// 连续参数修改只预览，点击保存后一次提交最终值，检查成功后展示新代码。
test("参数连续预览，保存成功后才能复制新代码", async () => {
  let submitted: Values = {};
  let resolve: ((response: Response) => void) | undefined;
  server((path, options) => {
    if (path.endsWith("/messages")) {
      submitted = JSON.parse(String(options?.body)).parameters;
      return new Promise<Response>((done) => {
        resolve = done;
      });
    }
    if (path === "/versions/version-2")
      return Response.json(remotionVersion("version-2", submitted));
    if (path === "/versions/version-2/artifacts/Export.tsx")
      return new Response("export const size = 88;");
  });
  render(<RemotionWorkspace />);
  await generate();
  slideFontSize(8);
  slideFontSize(16);
  expect(screen.getByLabelText<HTMLInputElement>("字号").value).toBe("88");
  expect(latestCopy().hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "保存资产" }).disabled).toBe(true);
  expect(submitted).toEqual({});
  fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
  await waitFor(() => expect(submitted.size).toBe(88), { timeout: 2000 });
  expect(
    fetchMock.mock.calls.filter((call) =>
      String(call[0]).endsWith("/messages"),
    ),
  ).toHaveLength(1);
  await act(async () =>
    resolve!(Response.json(remotionJob("succeeded", "version-2"))),
  );
  await waitFor(() =>
    expect(latestCopy().hasAttribute("disabled")).toBe(false),
  );
  expect(latestCode().textContent).toContain("size = 88");
});

// 参数未保存时连续更新隔离播放器且不锁控件；旧请求错误不覆盖最新画面，也不自动发起保存。
test("多项参数实时预览，过期回执被忽略", async () => {
  server();
  render(<RemotionWorkspace />);
  await generate();
  const iframe = screen.getByTitle<HTMLIFrameElement>("Remotion 字效播放器");
  const channel = new URL(iframe.src).hash.slice(1);
  const post = spyOn(iframe.contentWindow!, "postMessage");
  slideFontSize(8);
  const first = post.mock.calls.at(-1)![0];
  slideFontSize(16);
  fireEvent.change(screen.getByLabelText("文字"), {
    target: { value: "本地新标题" },
  });
  const last = post.mock.calls.at(-1)![0];
  expect(last.values).toMatchObject({ size: 88, text: "本地新标题" });
  expect(last.requestId).toBeGreaterThan(first.requestId);
  expect(screen.getByLabelText("字号").hasAttribute("disabled")).toBe(false);
  expect(screen.queryByText("正在渲染预览…")).toBeNull();
  expect(
    screen.getByRole("button", { name: "保存配置" }).hasAttribute("disabled"),
  ).toBe(false);
  expect(latestCopy().hasAttribute("disabled")).toBe(true);
  await act(async () =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        data: {
          type: "imv-preview-error",
          channel,
          requestId: first.requestId,
          message: "过期错误",
        },
      }),
    ),
  );
  expect(screen.queryByText("过期错误")).toBeNull();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 700)));
  expect(
    fetchMock.mock.calls.filter((call) =>
      String(call[0]).endsWith("/messages"),
    ),
  ).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "撤销修改" }));
  expect(post.mock.calls.at(-1)![0].values).toMatchObject({
    size: 64,
    text: "今日灵感",
  });
  expect(
    screen.getByRole("button", { name: "保存配置" }).hasAttribute("disabled"),
  ).toBe(true);
});

// 新增前提供有焦点管理的保存/放弃/取消对话框；取消继续编辑，放弃只清空本地视图。
test("新增会话提示未保存参数，取消或放弃", async () => {
  server();
  render(<RemotionWorkspace />);
  await generate();
  fireEvent.change(screen.getByLabelText("字号"), { target: { value: "80" } });
  fireEvent.click(within(screen.getByRole("complementary", { name: "字效历史会话" })).getByRole("button", { name: "新建会话" }));
  const dialog = await screen.findByRole("dialog", { name: "参数尚未保存" });
  expect(
    within(dialog).getByRole("button", { name: "保存并切换" }),
  ).toBeDefined();
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  expect(screen.getByLabelText<HTMLInputElement>("字号").value).toBe("80");
  fireEvent.click(within(screen.getByRole("complementary", { name: "字效历史会话" })).getByRole("button", { name: "新建会话" }));
  fireEvent.click(screen.getByRole("button", { name: "放弃修改并切换" }));
  expect(screen.queryByTitle("Remotion 字效播放器")).toBeNull();
  expect(
    fetchMock.mock.calls.filter((call) =>
      String(call[0]).endsWith("/messages"),
    ),
  ).toHaveLength(0);
});

// 保存失败保留可继续编辑的本地草稿，撤销后才恢复已保存值和复制能力。
test("参数保存失败保留草稿，撤销后恢复原值", async () => {
  server((path) =>
    path.endsWith("/messages")
      ? Response.json(remotionJob("failed"))
      : undefined,
  );
  render(<RemotionWorkspace />);
  await generate();
  fireEvent.change(screen.getByLabelText("字号"), { target: { value: "90" } });
  fireEvent.blur(screen.getByLabelText("字号"));
  fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
  await screen.findAllByText(
    "本次未能完成模板，请重试；已有结果仍可使用。",
    {},
    { timeout: 2000 },
  );
  await waitFor(() =>
    expect(screen.getByLabelText<HTMLInputElement>("字号").value).toBe("90"),
  );
  expect(latestCode().textContent).toContain("今日灵感");
  expect(latestCopy().hasAttribute("disabled")).toBe(true);
  expect(screen.getByLabelText("字号").hasAttribute("disabled")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "撤销修改" }));
  expect(screen.getByLabelText<HTMLInputElement>("字号").value).toBe("64");
  expect(latestCopy().hasAttribute("disabled")).toBe(false);
});

// 创建请求尚未返回就新增，旧任务留在历史但迟到结果不能回填新聊天。
test("新增隔离迟到的创建响应并保留旧任务", async () => {
  let resolve: ((response: Response) => void) | undefined;
  server((path) => {
    if (path === "/works")
      return new Promise<Response>((done) => {
        resolve = done;
      });
    if (path.endsWith("/cancel"))
      return Response.json(remotionJob("cancelled"));
  });
  render(<RemotionWorkspace />);
  fireEvent.change(screen.getByLabelText("字效描述"), {
    target: { value: "旧会话" },
  });
  fireEvent.submit(
    screen.getByRole("button", { name: "发送" }).closest("form")!,
  );
  await waitFor(() => expect(resolve).toBeDefined());
  fireEvent.click(within(screen.getByRole("complementary", { name: "字效历史会话" })).getByRole("button", { name: "新建会话" }));
  await act(async () =>
    resolve!(
      Response.json({ work: { id: "work-1" }, job: remotionJob("running") }),
    ),
  );
  await screen.findByRole("button", { name: /旧会话/ });
  expect(
    fetchMock.mock.calls.some((call) => String(call[0]).endsWith("/cancel")),
  ).toBe(false);
  expect(screen.queryByTitle("Remotion 字效播放器") === null).toBe(true);
  expect(within(screen.getByRole("log")).queryByText("旧会话") === null).toBe(
    true,
  );
});

// 预览只信任当前 iframe 的通道；背景直链在父页面播放，不进入字效协议或生成任务。
test("播放器握手隔离和背景直链更新", async () => {
  server();
  render(<RemotionWorkspace />);
  await generate(false);
  const iframe = screen.getByTitle<HTMLIFrameElement>("Remotion 字效播放器");
  const channel = new URL(iframe.src).hash.slice(1);
  const post = spyOn(iframe.contentWindow!, "postMessage");
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window,
        data: { type: "imv-preview-ready", channel },
      }),
    );
  });
  expect(post).not.toHaveBeenCalled();
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        data: { type: "imv-preview-ready", channel },
      }),
    );
  });
  expect(screen.getByLabelText("字号").hasAttribute("disabled")).toBe(true);
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        data: {
          type: "imv-preview-rendered",
          channel,
          requestId: post.mock.calls.at(-1)?.[0].requestId,
        },
      }),
    );
  });
  expect(screen.getByLabelText("字号").hasAttribute("disabled")).toBe(false);
  fireEvent.change(screen.getByLabelText("背景视频直链"), {
    target: { value: "https://media.test/demo.mp4" },
  });
  fireEvent.submit(
    screen.getByRole("button", { name: "加载" }).closest("form")!,
  );
  expect(screen.getByLabelText<HTMLVideoElement>("预览背景视频").src).toBe("https://media.test/demo.mp4");
  expect(post.mock.calls).toHaveLength(1);
  expect(post.mock.calls[0][0].background).toBe("");
  expect(
    fetchMock.mock.calls.filter((call) =>
      String(call[0]).endsWith("/messages"),
    ),
  ).toHaveLength(0);
});

// 非法颜色和非有限数不会通过参数校验，背景链接拒绝脚本、本地文件和内嵌凭据。
test("参数与背景链接的边界校验", () => {
  const controls = remotionVersion().candidate.config_schema.properties;
  expect(validValue(controls.size, NaN)).toBe(false);
  expect(validValue(controls.size, 601)).toBe(false);
  expect(validValue(controls.color, "#FFFFFF80")).toBe(true);
  expect(validValue(controls.color, "#fff")).toBe(false);
  expect(validValue(controls.text, " ")).toBe(false);
  for (const url of [
    "javascript:alert(1)",
    "file:///tmp/video.mp4",
    "https://user:secret@host/video.mp4",
  ])
    expect(() => backgroundUrl(url)).toThrow();
  expect(backgroundUrl("")).toBe("");
});

// 卸载清理 SSE 和计时器，但不能取消服务端任务。
test("卸载清理订阅并保留任务", async () => {
  const job: Job = remotionJob("running");
  const fake = server((path) => {
    if (path === "/works")
      return Response.json({ work: { id: "work-1" }, job });
    if (path.endsWith("/cancel"))
      return Response.json(remotionJob("cancelled"));
  });
  const clear = spyOn(window, "clearTimeout");
  const view = render(<RemotionWorkspace />);
  fireEvent.change(screen.getByLabelText("字效描述"), {
    target: { value: "测试卸载" },
  });
  fireEvent.submit(
    screen.getByRole("button", { name: "发送" }).closest("form")!,
  );
  await screen.findByRole("button", { name: "停止" });
  await waitFor(() => expect(fake.streams.size).toBe(1));
  view.unmount();
  await waitFor(() =>
    expect(
      fetchMock.mock.calls.some((call) => String(call[0]).endsWith("/cancel")),
    ).toBe(false),
  );
  await waitFor(() => expect(fake.streams.size).toBe(0));
  expect(clear).toHaveBeenCalled();
});

// StrictMode 重复挂载后仍能建立 SSE，成功事件可更新预览。
test("StrictMode 下仍能通过 SSE 收到成功结果", async () => {
  const fake = server((path) => {
    if (path === "/works")
      return Response.json({
        work: { id: "work-1" },
        job: remotionJob("running"),
      });
  });
  render(
    <StrictMode>
      <RemotionWorkspace />
    </StrictMode>,
  );
  fireEvent.change(screen.getByLabelText("字效描述"), {
    target: { value: "开发模式标题" },
  });
  fireEvent.submit(
    screen.getByRole("button", { name: "发送" }).closest("form")!,
  );
  await waitFor(() => expect(fake.streams.size).toBe(1));
  await act(async () => fake.advance(remotionJob()));
  await waitFor(
    () => expect(latestCopy().hasAttribute("disabled")).toBe(false),
    { timeout: 2500 },
  );
});

// 渲染中禁止第二次参数修改、图片变更和发送；文字草稿保留，终态后恢复交互。
test("渲染期间锁定所有输入操作，完成后恢复", async () => {
  let finish: ((response: Response) => void) | undefined;
  let submitted: Values = {};
  server((path, options) => {
    if (path.endsWith("/messages")) {
      submitted = JSON.parse(String(options?.body)).parameters;
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    }
    if (path === "/versions/version-2")
      return Response.json(remotionVersion("version-2", submitted));
  });
  render(<RemotionWorkspace />);
  await generate();
  fireEvent.change(screen.getByLabelText("字号"), { target: { value: "72" } });
  fireEvent.blur(screen.getByLabelText("字号"));
  fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
  await waitFor(() => expect(finish).toBeDefined(), { timeout: 2000 });
  expect(screen.getByLabelText("字号").hasAttribute("disabled")).toBe(true);
  expect(screen.getByLabelText("上传参考图片").hasAttribute("disabled")).toBe(
    true,
  );
  fireEvent.change(screen.getByLabelText("字号"), { target: { value: "96" } });
  fireEvent.change(screen.getByLabelText("字效描述"), {
    target: { value: "待发送草稿" },
  });
  fireEvent.keyDown(screen.getByLabelText("字效描述"), { key: "Enter" });
  expect(
    fetchMock.mock.calls.filter((call) =>
      String(call[0]).endsWith("/messages"),
    ),
  ).toHaveLength(1);
  expect(screen.getByLabelText<HTMLInputElement>("字号").value).toBe("72");
  await act(async () =>
    finish!(Response.json(remotionJob("succeeded", "version-2"))),
  );
  await waitFor(() =>
    expect(
      screen.getByTitle<HTMLIFrameElement>("Remotion 字效播放器").src,
    ).toContain("version-2"),
  );
  expect(screen.getByLabelText("字号").hasAttribute("disabled")).toBe(true);
  await previewReady();
  expect(screen.getByLabelText("字号").hasAttribute("disabled")).toBe(false);
  expect(screen.getByLabelText<HTMLTextAreaElement>("字效描述").value).toBe(
    "待发送草稿",
  );
  expect(
    screen.getByRole("button", { name: "发送" }).hasAttribute("disabled"),
  ).toBe(false);
});

// 背景视频解码失败只显示提示，不能锁定字效参数或触发 iframe 更新；重试同一直链会重建视频元素。
test("背景加载失败不影响字效编辑并可重试", async () => {
  server();
  render(<RemotionWorkspace />);
  await generate();
  const iframe = screen.getByTitle<HTMLIFrameElement>("Remotion 字效播放器");
  const post = spyOn(iframe.contentWindow!, "postMessage");
  fireEvent.change(screen.getByLabelText("背景视频直链"), {
    target: { value: "https://media.test/video.mp4" },
  });
  fireEvent.click(screen.getByRole("button", { name: "加载" }));
  const failed = screen.getByLabelText("预览背景视频");
  fireEvent.error(failed);
  expect(screen.getByText("背景视频无法播放，请检查文件格式或视频直链。")).toBeTruthy();
  expect(post).not.toHaveBeenCalled();
  expect(screen.getByLabelText("字号").hasAttribute("disabled")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "加载" }));
  expect(screen.getByLabelText("预览背景视频")).not.toBe(failed);
  expect(screen.queryByText("背景视频无法播放，请检查文件格式或视频直链。")).toBeNull();
});

// 本地文件读到元数据才播放；更换文件释放旧 blob，封存播放器不重载、不收到背景。
test("本地文件作为背景播放并在更换时释放", async () => {
  server();
  render(<RemotionWorkspace />);
  await generate();
  const iframe = screen.getByTitle<HTMLIFrameElement>("Remotion 字效播放器");
  const src = iframe.src;
  expect(new URL(src).searchParams.get("overlay")).toBe("true");
  const post = spyOn(iframe.contentWindow!, "postMessage");
  const revoke = spyOn(URL, "revokeObjectURL");
  const choose = (name: string) => fireEvent.change(screen.getByLabelText("本地预览视频文件"), {
    target: { files: [new File(["video"], name, { type: "video/mp4" })] },
  });
  choose("第一段.mp4");
  const video = screen.getByLabelText<HTMLVideoElement>("预览背景视频");
  const first = video.src;
  expect(first.startsWith("blob:")).toBe(true);
  expect(video.preload).toBe("metadata");
  const play = spyOn(video, "play").mockResolvedValue();
  expect(play).not.toHaveBeenCalled();
  fireEvent.loadedMetadata(video);
  expect(play).toHaveBeenCalledTimes(1);
  choose("第二段.mp4");
  expect(screen.getByLabelText<HTMLVideoElement>("预览背景视频").src).not.toBe(first);
  expect(revoke).toHaveBeenCalledWith(first);
  expect(iframe.src).toBe(src);
  expect(post).not.toHaveBeenCalled();
});

// 图片输入至少可单独创建任务，上传返回的素材 ID 用于生成；背景链接不发送给模型。
test("纯图片生成使用上传 ID，背景链接留在客户端", async () => {
  let uploaded = false;
  let created: Record<string, unknown> = {};
  server((path, options) => {
    if (path === "/assets") {
      uploaded = options?.body instanceof FormData;
      return Response.json({ id: "image-1" });
    }
    if (path === "/works") {
      created = JSON.parse(String(options?.body));
      return Response.json({ work: { id: "work-1" }, job: remotionJob() });
    }
  });
  render(<RemotionWorkspace />);
  fireEvent.change(screen.getByLabelText("背景视频直链"), {
    target: { value: "https://media.test/background.mp4" },
  });
  fireEvent.change(screen.getByLabelText("上传参考图片"), {
    target: {
      files: [new File(["fixture"], "reference.png", { type: "image/png" })],
    },
  });
  fireEvent.submit(
    screen.getByRole("button", { name: "发送" }).closest("form")!,
  );
  await waitFor(() =>
    expect(latestCopy().hasAttribute("disabled")).toBe(false),
  );
  expect(uploaded).toBe(true);
  expect(created).toEqual({
    images: [{ asset_id: "image-1" }],
    assets: ["image-1"].map((id) => ({ id, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==" })),
    composition: {
      width: 1080,
      height: 1920,
      fps: 30,
      duration_in_frames: 150,
    },
  });
});

// 超限图片立即拒绝，剪贴板拒绝访问时保留代码供手动复制。
test("图片限制与剪贴板失败反馈", async () => {
  server();
  render(<RemotionWorkspace />);
  fireEvent.change(screen.getByLabelText("上传参考图片"), {
    target: {
      files: [new File(["gif"], "reference.gif", { type: "image/gif" })],
    },
  });
  expect(
    screen.getByText("请选择不超过 10 MiB 的 PNG、JPEG 或 WebP 图片。"),
  ).toBeTruthy();
  await generate();
  spyOn(navigator.clipboard, "writeText").mockRejectedValue(
    new Error("denied"),
  );
  fireEvent.click(latestCopy());
  await screen.findByText("复制失败，请展开代码后手动选择复制。");
});

// 参考图可直接拖入输入区：不支持的格式提示错误，合规图片显示预览并可移除；拖入时出现遮罩。
test("拖入参考图校验格式并显示预览", async () => {
  server();
  render(<RemotionWorkspace />);
  const form = screen.getByLabelText("字效描述").closest("form")!;
  fireEvent.dragOver(form, { dataTransfer: { files: [] } });
  expect(screen.getByText("松开以添加参考图片")).toBeTruthy();
  fireEvent.drop(form, {
    dataTransfer: {
      files: [new File(["gif"], "reference.gif", { type: "image/gif" })],
    },
  });
  expect(screen.getByRole("alert").textContent).toBe(
    "请选择不超过 10 MiB 的 PNG、JPEG 或 WebP 图片。",
  );
  fireEvent.drop(form, {
    dataTransfer: {
      files: [new File(["png"], "dropped.png", { type: "image/png" })],
    },
  });
  expect(screen.getByAltText("参考图片：dropped.png")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "移除参考图片：dropped.png" }));
  expect(screen.queryByAltText("参考图片：dropped.png")).toBeNull();
});

/** 构造只含一项的剪贴板数据；kind 为 file 时 getAsFile 返回该文件。 */
function clipboard(file: File | null, type = file?.type ?? "text/plain") {
  return {
    clipboardData: {
      items: [{ kind: file ? "file" : "string", type, getAsFile: () => file }],
    },
  };
}

// #127：开始对话后仍可粘贴参考图并随修改提交；文字粘贴照常输入，任务进行中说明何时可再上传且不附图。
test("开始对话后可粘贴参考图提交，任务进行中说明锁定原因", async () => {
  let body: Record<string, unknown> = {};
  let uploads = 0;
  server((path, options) => {
    if (path === "/assets") {
      uploads += 1;
      return Response.json({ id: "image-2" });
    }
    if (path.endsWith("/messages")) {
      body = JSON.parse(String(options?.body));
      return Response.json({ ...remotionJob("running"), id: "edit-1" });
    }
  });
  render(<RemotionWorkspace />);
  await generate();
  const input = screen.getByLabelText("字效描述");
  const form = input.closest("form")!;
  expect(fireEvent.paste(input, clipboard(null))).toBe(true);
  fireEvent.paste(input, clipboard(new File(["gif"], "pasted.gif", { type: "image/gif" })));
  expect(screen.getByRole("alert").textContent).toBe(
    "请选择不超过 10 MiB 的 PNG、JPEG 或 WebP 图片。",
  );
  const pasted = new File(["png"], "pasted.png", { type: "image/png" });
  expect(fireEvent.paste(input, clipboard(pasted))).toBe(false);
  expect(screen.getByAltText("参考图片：pasted.png")).toBeTruthy();
  fireEvent.submit(form);
  await waitFor(() => expect(body).toHaveProperty("images"));
  expect(uploads).toBe(1);
  expect(body).toEqual({
    images: [{ asset_id: "image-2" }],
    assets: ["image-2"].map((id) => ({ id, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==" })),
    base_version_id: "version-1",
    context: { work_id: "work-1", job_id: "job-1", state: "[]" },
  });
  await screen.findByText("当前任务完成或停止后，可继续发送消息和上传图片。");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "图片" }).disabled).toBe(true);
  const late = new File(["png"], "late.png", { type: "image/png" });
  expect(fireEvent.dragOver(form, { dataTransfer: { files: [late] } })).toBe(false);
  expect(screen.queryByText("松开以添加参考图片")).toBeNull();
  expect(fireEvent.drop(form, { dataTransfer: { files: [late] } })).toBe(false);
  fireEvent.paste(input, clipboard(late));
  expect(screen.queryByAltText("参考图片：late.png")).toBeNull();
});

// #127：一条消息可附多张参考图（一次粘贴多张、再拖入），最多 4 张，可单独移除，按顺序上传并提交。
test("一条消息附多张参考图并按顺序提交", async () => {
  let body: Record<string, unknown> = {};
  let uploads = 0;
  server((path, options) => {
    if (path === "/assets") {
      uploads += 1;
      return Response.json({ id: `image-${uploads}` });
    }
    if (path.endsWith("/messages")) {
      body = JSON.parse(String(options?.body));
      return Response.json({ ...remotionJob("running"), id: "edit-2" });
    }
  });
  render(<RemotionWorkspace />);
  await generate();
  const input = screen.getByLabelText("字效描述");
  const form = input.closest("form")!;
  const png = (name: string) => new File([name], name, { type: "image/png" });
  fireEvent.paste(input, {
    clipboardData: {
      items: ["a.png", "b.png"].map((name) => ({
        kind: "file", type: "image/png", getAsFile: () => png(name),
      })),
    },
  });
  fireEvent.drop(form, { dataTransfer: { files: ["c.png", "d.png", "e.png"].map(png) } });
  expect(screen.getByRole("alert").textContent).toBe("每条消息最多附 4 张参考图片。");
  for (const name of ["a.png", "b.png", "c.png", "d.png"])
    expect(screen.getByAltText(`参考图片：${name}`)).toBeTruthy();
  expect(screen.queryByAltText("参考图片：e.png")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "移除参考图片：b.png" }));
  fireEvent.change(input, { target: { value: "参考这几张" } });
  fireEvent.submit(form);
  await waitFor(() => expect(body).toHaveProperty("images"));
  expect(uploads).toBe(3);
  expect(body).toEqual({
    instruction: "参考这几张",
    images: [{ asset_id: "image-1" }, { asset_id: "image-2" }, { asset_id: "image-3" }],
    assets: ["image-1", "image-2", "image-3"].map((id) => ({ id, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==" })),
    base_version_id: "version-1",
    context: { work_id: "work-1", job_id: "job-1", state: "[]" },
  });
});

// #127 审计：已有会话中参考图上传失败时服务端还没有任何写入；恢复草稿、按普通错误提示，不进入“刷新任务”恢复。
test("已有会话上传失败恢复草稿且不进入读取恢复", async () => {
  let messages = 0;
  let fail = true;
  server((path) => {
    if (path === "/assets")
      return fail ? new Response(null, { status: 503 }) : Response.json({ id: "image-9" });
    if (path.endsWith("/messages")) {
      messages += 1;
      return Response.json({ ...remotionJob("running"), id: "edit-9" });
    }
  });
  render(<RemotionWorkspace />);
  await generate();
  const input = screen.getByLabelText<HTMLTextAreaElement>("字效描述");
  fireEvent.change(input, { target: { value: "参考这张" } });
  fireEvent.paste(input, clipboard(new File(["png"], "retry.png", { type: "image/png" })));
  fireEvent.submit(input.closest("form")!);
  await screen.findByText(/参考图片上传失败.*消息尚未发送/);
  expect(messages).toBe(0);
  expect(screen.queryByRole("button", { name: "刷新任务" })).toBeNull();
  // 草稿与错误提示同一次渲染提交，不依赖 effect 时序。
  expect(input.value).toBe("参考这张");
  expect(screen.getByAltText("参考图片：retry.png")).toBeTruthy();
  expect(within(screen.getByRole("log")).queryByText("参考这张")).toBeNull();
  fail = false;
  fireEvent.submit(input.closest("form")!);
  await waitFor(() => expect(messages).toBe(1));
});

// #127：回答澄清问题时也可只附一张参考图，答案绑定提出问题的任务。
test("澄清回答可只附参考图", async () => {
  let body: Record<string, unknown> = {};
  server((path, options) => {
    if (path === "/works")
      return Response.json({
        work: { id: "work-1" },
        job: remotionJob("needs_input"),
      });
    if (path === "/assets") return Response.json({ id: "image-3" });
    if (path.endsWith("/messages")) {
      body = JSON.parse(String(options?.body));
      return Response.json(remotionJob());
    }
  });
  render(<RemotionWorkspace />);
  fireEvent.change(screen.getByLabelText("字效描述"), {
    target: { value: "帮我制作标题" },
  });
  const form = screen.getByLabelText("字效描述").closest("form")!;
  fireEvent.submit(form);
  await screen.findByText("标题写什么？");
  fireEvent.drop(form, {
    dataTransfer: {
      files: [new File(["png"], "answer.png", { type: "image/png" })],
    },
  });
  fireEvent.submit(form);
  await waitFor(() =>
    expect(body).toEqual({
      images: [{ asset_id: "image-3" }],
    assets: ["image-3"].map((id) => ({ id, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==" })),
      reply_to_job_id: "job-1",
      context: { work_id: "work-1", job_id: "job-1", state: "[]" },
    }),
  );
});

// 参数写入结果未知时保留草稿，先只读恢复确认任务，不自动重发。
test("参数提交网络失败保留草稿，读取恢复后可继续编辑", async () => {
  server((path) => {
    if (path.endsWith("/messages")) throw new TypeError("offline");
  });
  render(<RemotionWorkspace />);
  await generate();
  fireEvent.change(screen.getByLabelText("字号"), { target: { value: "90" } });
  fireEvent.blur(screen.getByLabelText("字号"));
  fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
  await screen.findByText(
    /无法连接服务端，请确认服务已启动。/,
    {},
    { timeout: 2000 },
  );
  fireEvent.click(screen.getByRole("button", { name: "刷新任务" }));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "刷新任务" }) === null).toBe(
      true,
    ),
  );
  const iframe = screen.getByTitle<HTMLIFrameElement>("Remotion 字效播放器");
  const channel = new URL(iframe.src).hash.slice(1);
  // 预览失败不丢弃参数草稿，也不发起重复保存。
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        data: { type: "imv-preview-error", channel, message: "测试渲染失败" },
      }),
    );
  });
  expect(screen.getByLabelText<HTMLInputElement>("字号").value).toBe("90");
  expect(screen.getByLabelText("字号").hasAttribute("disabled")).toBe(false);
  expect(
    fetchMock.mock.calls.filter((call) =>
      String(call[0]).endsWith("/messages"),
    ),
  ).toHaveLength(1);
});

// 会话快照读取失败允许手动恢复，不重新提交生成请求。
test("刷新会话恢复读取而不重复生成", async () => {
  const fake = server((path) => {
    if (path === "/works")
      return Response.json({
        work: { id: "work-1" },
        job: remotionJob("running"),
      });
  });
  // 首次从本地会话库恢复失败，刷新任务只重新读取，不重复创建。
  spyOn(local, "snapshot").mockRejectedValueOnce(new Error("本地会话库读取失败"));
  render(<RemotionWorkspace />);
  fireEvent.change(screen.getByLabelText("字效描述"), {
    target: { value: "恢复测试" },
  });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await screen.findByRole("button", { name: "刷新任务" }, { timeout: 2500 });
  expect(
    screen.getByRole("button", { name: "发送" }).hasAttribute("disabled"),
  ).toBe(true);
  fake.advance(remotionJob());
  fireEvent.click(screen.getByRole("button", { name: "刷新任务" }));
  await waitFor(() =>
    expect(latestCopy().hasAttribute("disabled")).toBe(false),
  );
  expect(
    fetchMock.mock.calls.filter((call) => String(call[0]).endsWith("/works")),
  ).toHaveLength(1);
});

// 输入完整文字和数字后再提交，避免首个字符立即触发渲染并锁住后续输入。
test("参数文字实时预览，Enter 不自动保存", async () => {
  let submitted: Values = {};
  server((path, options) => {
    if (path.endsWith("/messages")) {
      submitted = JSON.parse(String(options?.body)).parameters;
      return Response.json(remotionJob("failed"));
    }
  });
  render(<RemotionWorkspace />);
  await generate();
  const text = screen.getByLabelText("文字");
  fireEvent.change(text, { target: { value: "新" } });
  fireEvent.change(text, { target: { value: "新的标题" } });
  expect(text.hasAttribute("disabled")).toBe(false);
  expect(
    fetchMock.mock.calls.filter((call) =>
      String(call[0]).endsWith("/messages"),
    ),
  ).toHaveLength(0);
  fireEvent.keyDown(text, { key: "Enter" });
  expect(text.hasAttribute("disabled")).toBe(false);
  expect(submitted).toEqual({});
  fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
  await waitFor(() => expect(submitted.text).toBe("新的标题"), {
    timeout: 2000,
  });
});

// 持续 404/503 不能堵塞后续 SSE；保留旧代码可复制，读取重试不重复提交生成。
test.each([404, 503])(
  "新版 Export 持续 %s 时保留结果并继续会话",
  async (status) => {
    let available = false;
    const fake = server((path) => {
      if (path === "/versions/version-2")
        return Response.json(remotionVersion("version-2", { size: 72 }));
      if (path === "/versions/version-2/artifacts/Export.tsx")
        return available
          ? new Response("export const size = 72;")
          : new Response(null, { status });
    });
    const view = render(<RemotionWorkspace />);
    await generate();
    const frame = screen.getByTitle<HTMLIFrameElement>("Remotion 字效播放器");
    const src = frame.src;
    const oldCode = latestCode().textContent;
    await waitFor(() => expect(fake.streams.size).toBe(1));
    await act(async () =>
      fake.advance({ ...remotionJob("succeeded", "version-2"), id: "edit-2" }),
    );
    await screen.findByText(/新版本读取失败/);
    expect(latestCopy().hasAttribute("disabled")).toBe(false);
    expect(latestCode().textContent).toBe(oldCode);
    expect(frame.src).toBe(src);
    expect(screen.getByLabelText<HTMLInputElement>("字号").value).toBe("64");
    await act(async () =>
      fake.advance({
        ...remotionJob("answered"),
        id: "answer-3",
        message: "产物失败之后的回答",
      }),
    );
    await screen.findByText("产物失败之后的回答");
    fireEvent.change(screen.getByLabelText("字效描述"), {
      target: { value: "继续制作" },
    });
    expect(
      screen.getByRole("button", { name: "发送" }).hasAttribute("disabled"),
    ).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "重新读取结果" }));
    await screen.findByText(/新版本读取失败/);
    await waitFor(() =>
      expect(latestCopy().hasAttribute("disabled")).toBe(false),
    );
    available = true;
    fireEvent.click(screen.getByRole("button", { name: "重新读取结果" }));
    await waitFor(() =>
      expect(latestCode().textContent).toContain("size = 72"),
    );
    await previewReady();
    expect(screen.queryByText(/新版本读取失败/)).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>("字号").value).toBe("72");
    expect(
      fetchMock.mock.calls.filter((call) => call[1]?.method === "POST" && !String(call[0]).endsWith("/ack")),
    ).toHaveLength(1);
    view.unmount();
    expect(fake.streams.size).toBe(0);
  },
);

// Enter 或失焦只更新草稿，读取恢复不得覆盖草稿；显式保存后才进入任务。
test.each(["Enter", "blur"])(
  "参数%s编辑期间不能读取恢复旧基线",
  async (trigger) => {
    let available = false;
    let finish: ((response: Response) => void) | undefined;
    const submitted: { base_version_id: string; parameters: Values }[] = [];
    const fake = server((path, options) => {
      if (path === "/versions/version-2")
        return Response.json(
          remotionVersion("version-2", { text: "新标题", size: 72 }),
        );
      if (path === "/versions/version-2/artifacts/Export.tsx")
        return available
          ? new Response('export const title = "新标题";')
          : new Response(null, { status: 404 });
      if (path.endsWith("/messages")) {
        submitted.push(JSON.parse(String(options?.body)));
        return new Promise((resolve) => {
          finish = resolve;
        });
      }
    });
    render(<RemotionWorkspace />);
    await generate();
    await waitFor(() => expect(fake.streams.size).toBe(1));
    await act(async () =>
      fake.advance({ ...remotionJob("succeeded", "version-2"), id: "edit-2" }),
    );
    const retry = await screen.findByRole<HTMLButtonElement>("button", {
      name: "重新读取结果",
    });
    // 读取恢复从本地会话库重读快照；草稿未保存期间不得发生。
    const reads = spyOn(local, "snapshot");
    available = true;
    const size = screen.getByLabelText("字号");
    fireEvent.change(size, { target: { value: "80" } });
    if (trigger === "Enter") fireEvent.keyDown(size, { key: "Enter" });
    else fireEvent.blur(size);
    fireEvent.click(retry);
    expect(retry.disabled).toBe(true);
    expect(reads).not.toHaveBeenCalled();
    expect(submitted).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    await waitFor(() => expect(submitted).toHaveLength(1), { timeout: 2000 });
    expect(retry.disabled).toBe(true);
    expect(submitted[0].base_version_id).toBe("version-1");
    expect(submitted[0].parameters).toEqual({ size: 80 });
    // 该操作结束后的快照恢复才接收 v2；延迟任务不得再次覆盖新标题。
    await act(async () =>
      finish!(
        Response.json({
          ...remotionJob("answered"),
          id: "edit-3",
          message: "保留现状",
        }),
      ),
    );
    await waitFor(() => expect(latestCode().textContent).toContain("新标题"));
    await previewReady();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 700)));
    expect(screen.getByLabelText<HTMLInputElement>("文字").value).toBe(
      "新标题",
    );
    expect(screen.getByLabelText<HTMLInputElement>("字号").value).toBe("72");
    expect(submitted).toHaveLength(1);
  },
);
