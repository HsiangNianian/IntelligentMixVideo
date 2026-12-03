/** 固定画布生成协议测试：首次请求、上传互斥、会话隔离及历史实际规格；执行 bun run test。 */
import { expect, test } from "bun:test";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { RemotionWorkspace } from "@/features/remotion_templates/RemotionWorkspace";
import { durationFrames } from "@/features/remotion_templates/composition";
import { useTemplateSession } from "@/features/remotion_templates/useTemplateSession";
import { remotionServer } from "./remotion-server";
import { remotionJob, remotionVersion } from "./remotion-fixtures";
import { fetchMock } from "./setup";
import { updateDrafts } from "@/lib/update-guard";
import { ChatPanel } from "@/features/remotion_templates/ChatPanel";

/** 仅提取创建任务的写请求，不把历史列表读取算成重复提交。 */
function creations() {
  return fetchMock.mock.calls
    .filter(([url, options]) => String(url).endsWith("/works") && options?.method === "POST")
    .map(([, options]) => JSON.parse(String(options?.body)));
}

// 画布直接钉死：不提供画布或帧率入口，只显示固定规格说明；时长默认 5 秒。
test("新会话钉死固定画布并发送固定初始配置", async () => {
  remotionServer(path => path === "/works"
    ? Response.json({ work: { id: "work-1" }, job: remotionJob("running") })
    : undefined);
  await act(async () => { render(<RemotionWorkspace />); });
  expect(screen.getByLabelText("生成配置").textContent).toBe("1080×1920 · 30 FPS");
  for (const name of ["画布", "帧率", "Sprite 类型"]) {
    expect(screen.queryByRole("combobox", { name })).toBeNull();
  }
  expect(screen.getByRole("combobox", { name: "预览时长" }).textContent).toContain("5 秒");
  expect(screen.queryByLabelText("画布宽度（像素）")).toBeNull();
  expect(screen.queryByLabelText("画布高度（像素）")).toBeNull();
  fireEvent.change(screen.getByLabelText("字效描述"), { target: { value: "生成标题" } });
  // 等待创建响应更新会话；请求已发出不代表 React 已完成状态更新。
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "发送" })); });
  await waitFor(() => expect(creations()).toHaveLength(1));
  expect(creations()[0]).toEqual({
    description: "生成标题",
    composition: { width: 1080, height: 1920, fps: 30, duration_in_frames: 150 },
  });
  // 创建任务挂起时发送入口被停止替换，图片入口同步锁定，避免重复提交与换图。
  expect(screen.queryByRole("button", { name: "发送" })).toBeNull();
  expect(screen.getByRole("button", { name: "停止" })).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "图片" }).disabled).toBe(true);
});

// 四行双语通过滑动条选择：首次请求带物理行数与开关，创建后选择入口消失，不再发送旧 two_tier。
test("滑动选择四行双语后首次请求携带行数和开关", async () => {
  remotionServer(path => path === "/works"
    ? Response.json({ work: { id: "work-1" }, job: remotionJob("running") })
    : undefined);
  await act(async () => { render(<RemotionWorkspace />); });
  fireEvent.click(screen.getByRole("switch", { name: "关键词字效" }));
  fireEvent.click(screen.getByRole("switch", { name: "双语字幕" }));
  fireEvent.click(screen.getByRole("button", { name: "选择行数" }));
  const slider = screen.getByRole("slider", { name: "字效行数" });
  expect(slider.getAttribute("aria-valuetext")).toBe("自动");
  fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(slider.getAttribute("aria-valuetext")).toBe("2 行");
  fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(slider.getAttribute("aria-valuetext")).toBe("4 行");
  fireEvent.keyDown(slider, { key: "Escape" });
  fireEvent.change(screen.getByLabelText("字效描述"), { target: { value: "生成标题" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "发送" })); });
  await waitFor(() => expect(creations()).toHaveLength(1));
  expect(creations()[0]).toMatchObject({ description: "生成标题", keyword_effect: true, line_count: 4, bilingual: true });
  expect(creations()[0]).not.toHaveProperty("two_tier");
  await waitFor(() => expect(screen.queryAllByRole("switch").length).toBe(0));
  expect(screen.queryByRole("button", { name: "选择行数" })).toBeNull();
});

// 非双语的每个明确档位都发送准确物理行数；自动档省略字段由首个创建用例覆盖。
test.each([1, 2, 3, 4])("滑动选择非双语 %i 行并提交", async (count) => {
  remotionServer(path => path === "/works"
    ? Response.json({ work: { id: "work-1" }, job: remotionJob("running") })
    : undefined);
  await act(async () => { render(<RemotionWorkspace />); });
  fireEvent.click(screen.getByRole("button", { name: "选择行数" }));
  const slider = screen.getByRole("slider", { name: "字效行数" });
  for (let index = 0; index < count; index++) fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(slider.getAttribute("aria-valuetext")).toBe(`${count} 行`);
  fireEvent.keyDown(slider, { key: "Escape" });
  fireEvent.change(screen.getByLabelText("字效描述"), { target: { value: "多行标题" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "发送" })); });
  await waitFor(() => expect(creations()).toHaveLength(1));
  expect(creations()[0].line_count).toBe(count);
  expect(creations()[0]).not.toHaveProperty("bilingual");
});

// 开启双语时将奇数物理行补到最近的完整中英组；关闭双语后保留偶数选择。
test.each([[1, 2], [3, 4]])("%i 行开启双语后调整为 %i 行", async (count, paired) => {
  render(<ChatPanel messages={[]} first busy={false} disabled={false} canStop={false} onSend={() => {}} onStop={() => {}} />);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "选择行数" })); });
  fireEvent.click(screen.getByRole("button", { name: `${count} 行` }));
  fireEvent.keyDown(screen.getByRole("slider"), { key: "Escape" });
  fireEvent.click(screen.getByRole("switch", { name: "双语字幕" }));
  expect(screen.getByRole("button", { name: "选择行数" }).textContent).toContain(`${paired} 行`);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "选择行数" })); });
  expect(screen.queryByRole("button", { name: "1 行" })).toBeNull();
  expect(screen.queryByRole("button", { name: "3 行" })).toBeNull();
  expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe(`${paired} 行`);
  fireEvent.keyDown(screen.getByRole("slider"), { key: "Escape" });
  fireEvent.click(screen.getByRole("switch", { name: "双语字幕" }));
  expect(screen.getByRole("button", { name: "选择行数" }).textContent).toContain(`${paired} 行`);
});

// 进入上传或生成锁时，即使行数浮层尚未关闭，也不能改变选择或重置。
test("任务锁禁用已经展开的行数选择", async () => {
  const props = { messages: [], first: true, busy: false, canStop: false, onSend: () => {}, onStop: () => {} };
  const { rerender } = render(<ChatPanel {...props} disabled={false} />);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "选择行数" })); });
  fireEvent.click(screen.getByRole("button", { name: "3 行" }));
  await act(async () => { rerender(<ChatPanel {...props} disabled />); });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "选择行数" }).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "重置为自动" }).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "4 行" }).disabled).toBe(true);
  expect(screen.getByRole("slider").hasAttribute("data-disabled")).toBe(true);
});

/** 选择下拉中的一项（Radix Select 通过键盘事件操作）。 */
async function chooseDuration(option: string) {
  fireEvent.keyDown(screen.getByRole("combobox", { name: "预览时长" }), { key: "ArrowDown" });
  fireEvent.keyDown(await screen.findByRole("option", { name: option }), { key: "Enter" });
}

// 只调整新会话选项、尚未输入文字时也必须保护；恢复默认值后解除更新阻塞。
test("未发送的生成选项参与更新草稿检查", async () => {
  remotionServer();
  await act(async () => { render(<RemotionWorkspace />); });
  const input = screen.getByLabelText("字效描述");
  expect(updateDrafts()).not.toContain(input);
  for (const name of ["关键词字效", "双语字幕"]) {
    fireEvent.click(screen.getByRole("switch", { name }));
    expect(updateDrafts()).toContain(input);
    fireEvent.click(screen.getByRole("switch", { name }));
    expect(updateDrafts()).not.toContain(input);
  }
  fireEvent.click(screen.getByRole("button", { name: "选择行数" }));
  fireEvent.click(screen.getByRole("button", { name: "3 行" }));
  expect(updateDrafts()).toContain(input);
  fireEvent.click(screen.getByRole("button", { name: "重置为自动" }));
  expect(updateDrafts()).not.toContain(input);
  fireEvent.keyDown(screen.getByRole("slider"), { key: "Escape" });
  await chooseDuration("10 秒");
  expect(updateDrafts()).toContain(input);
  await chooseDuration("5 秒");
  expect(updateDrafts()).not.toContain(input);
  await chooseDuration("自定义");
  expect(updateDrafts()).toContain(input);
});

// 常用时长：选 10 秒后首次请求携带 300 帧，帧率与画布不变。
test("选择常用时长后按整帧发送", async () => {
  remotionServer(path => path === "/works"
    ? Response.json({ work: { id: "work-1" }, job: remotionJob("running") })
    : undefined);
  await act(async () => { render(<RemotionWorkspace />); });
  await chooseDuration("10 秒");
  fireEvent.change(screen.getByLabelText("字效描述"), { target: { value: "生成标题" } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(creations()).toHaveLength(1));
  expect(creations()[0].composition).toEqual({ width: 1080, height: 1920, fps: 30, duration_in_frames: 300 });
  // 会话创建后时长固定，选择入口随之消失。
  await waitFor(() => expect(screen.queryByRole("combobox", { name: "预览时长" })).toBeNull());
});

// 自定义时长：小数秒四舍五入到整帧；超过 30 秒或无效时禁止发送并提示，修正后恢复。
test("自定义时长换算整帧并拦截超限输入", async () => {
  remotionServer(path => path === "/works"
    ? Response.json({ work: { id: "work-1" }, job: remotionJob("running") })
    : undefined);
  await act(async () => { render(<RemotionWorkspace />); });
  await chooseDuration("自定义");
  fireEvent.change(screen.getByLabelText("字效描述"), { target: { value: "生成标题" } });
  const send = screen.getByRole<HTMLButtonElement>("button", { name: "发送" });
  expect(send.disabled).toBe(true);
  // 审计复现：空输入时发送按钮曾无故变灰；现在输入框下说明范围，但不作为错误播报。
  expect(screen.getByText("请输入不超过 30 秒、至少 1 帧的时长").getAttribute("role")).toBeNull();
  expect(screen.getByLabelText("自定义预览时长（秒）").getAttribute("aria-describedby")).toBe(screen.getByText("请输入不超过 30 秒、至少 1 帧的时长").id);
  fireEvent.change(screen.getByLabelText("自定义预览时长（秒）"), { target: { value: "31" } });
  expect(screen.getByRole("alert").textContent).toBe("请输入不超过 30 秒、至少 1 帧的时长");
  expect(send.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("自定义预览时长（秒）"), { target: { value: "2.55" } });
  expect(screen.queryByText("请输入不超过 30 秒、至少 1 帧的时长")).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "发送" }).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(creations()).toHaveLength(1));
  expect(creations()[0].composition.duration_in_frames).toBe(77);
});

// PR #111 审查复现：曾另设 0.1 秒下限，服务端接受的 1～2 帧时长（30 FPS 下 0.02、0.05 秒）被拒绝；现在按取整后的帧数校验 1～900 帧。
test("时长按取整后的帧数校验 1 帧～30 秒", () => {
  expect(durationFrames(0.02)).toBe(1);
  expect(durationFrames(0.05)).toBe(2);
  expect(durationFrames(0.01)).toBeNull();
  expect(durationFrames(30)).toBe(900);
  expect(durationFrames(30.01)).toBe(900);
  expect(durationFrames(30.02)).toBeNull();
  expect(durationFrames(Number.NaN)).toBeNull();
  expect(durationFrames(Number.POSITIVE_INFINITY)).toBeNull();
});

// 审计复现：超出范围的值曾让发送按钮可用，点击被浏览器原生校验拦截，Enter 却直接创建请求；现在两条路径一致，
// 范围内的短时长也不被原生 min/max 拦下点击。
test("超出范围的自定义时长既不能点击也不能按 Enter 发送", async () => {
  remotionServer(path => path === "/works"
    ? Response.json({ work: { id: "work-1" }, job: remotionJob("running") })
    : undefined);
  await act(async () => { render(<RemotionWorkspace />); });
  await chooseDuration("自定义");
  const description = screen.getByLabelText("字效描述");
  fireEvent.change(description, { target: { value: "生成标题" } });
  const input = screen.getByLabelText<HTMLInputElement>("自定义预览时长（秒）");
  const send = screen.getByRole<HTMLButtonElement>("button", { name: "发送" });
  for (const value of ["0.01", "30.02"]) {
    fireEvent.change(input, { target: { value } });
    expect(send.disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("请输入不超过 30 秒、至少 1 帧的时长");
    fireEvent.keyDown(description, { key: "Enter" });
  }
  fireEvent.change(input, { target: { value: "0.05" } });
  expect(input.checkValidity()).toBe(true);
  expect(send.disabled).toBe(false);
  fireEvent.keyDown(description, { key: "Enter" });
  await waitFor(() => expect(creations()).toHaveLength(1));
  expect(creations()[0].composition.duration_in_frames).toBe(2);
});

// 没有用户输入时不能创建任务；删除可变表单不绕过已有发送条件。
test("空白描述不创建任务", () => {
  remotionServer();
  const { result } = renderHook(() => useTemplateSession(() => {}));
  act(() => result.current.send("  "));
  expect(creations()).toHaveLength(0);
  expect(result.current.messages).toHaveLength(0);
});

// 上传未完成前只能持有一条写请求；失败后允许用户显式重试原图。
test("图片上传互斥且失败后可重试固定配置", async () => {
  let finish!: (response: Response) => void;
  remotionServer(path => path === "/assets"
    ? new Promise<Response>(resolve => { finish = resolve; })
    : undefined);
  const { result } = renderHook(() => useTemplateSession(() => {}));
  const image = new File(["image"], "test.png", { type: "image/png" });
  act(() => {
    result.current.send("", [image]);
    result.current.send("重复上传", [image]);
  });
  expect(result.current.busy).toBe("chat");
  // 请求先读取本机设备 ID 再发出，需等待一个微任务。
  await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/assets"))).toHaveLength(1));
  expect(creations()).toHaveLength(0);
  await act(async () => finish(new Response(null, { status: 503 })));
  await waitFor(() => expect(result.current.busy).toBeNull());
  expect(creations()).toHaveLength(0);
  const uploads = fetchMock.mock.calls.length;
  act(() => result.current.send("", [image]));
  await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(uploads));
  await act(async () => finish(Response.json({ id: "asset-1" })));
  await waitFor(() => expect(result.current.version).not.toBeNull());
  expect(creations()).toEqual([{
    images: [{ asset_id: "asset-1" }],
    assets: ["asset-1"].map((id) => ({ id, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==" })),
    composition: { width: 1080, height: 1920, fps: 30, duration_in_frames: 150 },
  }]);
});

// 切换到空白会话后，旧上传回执不能悄悄创建旧请求或污染新会话。
test("迟到上传不跨会话创建作品", async () => {
  let finish!: (response: Response) => void;
  remotionServer(path => path === "/assets"
    ? new Promise<Response>(resolve => { finish = resolve; })
    : undefined);
  const { result } = renderHook(() => useTemplateSession(() => {}));
  act(() => result.current.send("旧图片", [new File(["image"], "test.png", { type: "image/png" })]));
  await waitFor(() => expect(finish).toBeDefined());
  act(() => result.current.reset());
  await act(async () => finish(Response.json({ id: "asset-old" })));
  expect(creations()).toHaveLength(0);
  expect(result.current.workId).toBeNull();
  expect(result.current.messages).toHaveLength(0);
  act(() => result.current.send("新会话"));
  await waitFor(() => expect(creations()).toHaveLength(1));
  expect(creations()[0]).toEqual({
    description: "新会话",
    composition: { width: 1080, height: 1920, fps: 30, duration_in_frames: 150 },
  });
});

// 已有成功结果的实际时长只属于该会话，新会话重新发送独立初始规格。
test("新增会话不沿用上一次组合的时长", async () => {
  remotionServer(path => {
    if (path === "/versions/version-1") {
      const version = remotionVersion();
      version.spec.composition.duration_in_frames = 420;
      return Response.json(version);
    }
  });
  const { result } = renderHook(() => useTemplateSession(() => {}));
  act(() => result.current.send("十四秒组合"));
  await waitFor(() => expect(result.current.version?.spec.composition.duration_in_frames).toBe(420));
  act(() => result.current.reset());
  act(() => result.current.send("新的组合"));
  await waitFor(() => expect(creations()).toHaveLength(2));
  expect(creations()[1].composition).toEqual({ width: 1080, height: 1920, fps: 30, duration_in_frames: 150 });
});

// 恢复历史时只展示成功版本的事实配置，不用当前默认值覆盖历史记录。
test("成功版本配置从服务端恢复，后续消息不携带生成配置", async () => {
  remotionServer((path) => {
    if (path === "/versions/version-1") {
      const version = remotionVersion();
      version.spec.composition = {
        width: 1280,
        height: 720,
        fps: 25,
        duration_in_frames: 200,
      };
      return Response.json(version);
    }
    if (path.endsWith("/messages"))
      return Response.json(remotionJob("answered"));
  });
  const { result, unmount } = renderHook(() => useTemplateSession(() => {}));
  act(() => result.current.send("生成"));
  await waitFor(() => expect(result.current.version).not.toBeNull());
  act(() => result.current.send("你好"));
  await waitFor(() =>
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/messages")),
    ).toBe(true),
  );
  const edit = fetchMock.mock.calls.find(([url]) =>
    String(url).endsWith("/messages"),
  )!;
  expect(JSON.parse(String(edit[1]?.body))).not.toHaveProperty("composition");
  unmount();
  render(<RemotionWorkspace />);
  expect((await screen.findByLabelText("成功版本配置")).textContent).toBe(
    "1280×720 · 25 FPS · 8 秒（200 帧）",
  );
  expect(screen.queryByRole("region", { name: "生成配置" })).toBeNull();
});
