/** 操练场行为测试：隔离 HTTP 与桌面存储，覆盖合成、持久化及查询/本地记录故障恢复；执行 bun run test playground.test.tsx。 */
import { expect, jest, test } from "bun:test";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { PlaygroundWorkspace } from "@/features/video_composition/PlaygroundWorkspace";
import { emptyPlayground, loadPlayground, savePlayground } from "@/features/video_composition/playgroundState";
import { apiBase, setApiBase } from "@/lib/api-base";
import type { CompositionTask } from "@/features/video_composition/api";
import { fetchMock, mockDesktop } from "./setup";
import { jsonListResponse, savedTemplate } from "./fixtures";

/** 成功结果使用独立视频地址，模拟真实查询响应。 */
function completed(taskId = "task-1"): CompositionTask {
  return { taskId, status: "succeeded", stage: "completed", result: { videoUrl: "https://media.test/playground.mp4", durationSeconds: 8 }, error: null, createdAt: "2026-10-26T00:00:00Z", updatedAt: "2026-10-26T00:01:00Z" };
}

/** 模板列表里已保存模板对应的单选项（名称与 ID 前 8 位组成可读名称）。 */
function templateRadio() {
  return screen.findByRole<HTMLInputElement>("radio", { name: new RegExp(savedTemplate().name) });
}

/** 在模板列表里点选已保存的模板，等列表可用后再点。 */
async function selectTemplate() {
  const radio = await templateRadio();
  await waitFor(() => expect(radio.disabled).toBe(false));
  fireEvent.click(radio);
}

/** 桌面替换设置 IPC；浏览器使用实际 localStorage，允许检查原始损坏记录是否被覆盖。 */
function playgroundStorage(kind: "browser" | "desktop") {
  const settings: Record<string, Record<string, unknown>> = { ims: { region: "keep" } };
  if (kind === "desktop") mockDesktop(async (command, args) => {
    expect(command).toBe("local_settings");
    if (args.id) settings[String(args.id)] = args.values as Record<string, unknown>;
    return structuredClone(settings);
  });
  return {
    settings,
    read: (key: string) => kind === "desktop" ? settings[key]?.state : localStorage.getItem(key),
    write: (key: string, value: string) => {
      if (kind === "desktop") settings[key] = { state: value };
      else localStorage.setItem(key, value);
    },
  };
}

// 场景：三个样本都按所选模式只提交一次；浏览器与桌面重开恢复模式、模板和成片，不再次合成。
test.each([
  ["browser", "standard", "IP口播"], ["browser", "materials_voice", "情景展示"], ["browser", "materials_silent", "新闻体"],
  ["desktop", "standard", "IP口播"], ["desktop", "materials_voice", "情景展示"], ["desktop", "materials_silent", "新闻体"],
] as const)("样本选择、合成和重开恢复：%s / %s", async (kind, mode, label) => {
  playgroundStorage(kind);
  const requests: { url: string; body?: string | null }[] = [];
  fetchMock.mockImplementation((async (url, init) => {
    requests.push({ url: String(url), body: init?.body as string });
    if (String(url).endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (String(url).endsWith("/playground")) return Response.json({ code: 200, data: "task-1" });
    return Response.json(completed());
  }) as typeof fetch);
  const view = render(<PlaygroundWorkspace />);
  await selectTemplate();
  for (const name of ["IP口播", "情景展示", "新闻体"]) expect(screen.getByRole<HTMLButtonElement>("button", { name: new RegExp(name) }).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: new RegExp(label) }));
  expect(screen.getByRole("button", { name: new RegExp(label) }).getAttribute("aria-pressed")).toBe("true");
  const submit = screen.getByRole("button", { name: "开始合成" });
  fireEvent.click(submit);
  fireEvent.click(submit);
  const player = await screen.findByLabelText<HTMLVideoElement>("合成视频播放器");
  expect(player.src).toBe(completed().result!.videoUrl);
  await waitFor(async () => expect((await loadPlayground(apiBase())).state.video?.taskId).toBe("task-1"));
  expect(requests.filter((item) => item.body).map((item) => JSON.parse(item.body!))).toEqual([{ mode, styleId: savedTemplate().template_id, requestId: expect.any(String) }]);
  const state = (await loadPlayground(apiBase())).state;
  expect([state.mode, state.taskMode, state.video?.mode]).toEqual([mode, mode, mode]);
  view.unmount();
  render(<PlaygroundWorkspace />);
  expect((await screen.findByLabelText<HTMLVideoElement>("合成视频播放器")).src).toBe(player.src);
  await waitFor(async () => expect((await templateRadio()).checked).toBe(true));
  expect(screen.getByRole("button", { name: new RegExp(label) }).getAttribute("aria-pressed")).toBe("true");
  // 改选只改变下次合成的内容；已完成任务和成片保留各自的样本标签。
  fireEvent.click(screen.getByRole("button", { name: /新闻体/ }));
  expect(within(screen.getByRole("region", { name: "合成任务" })).getByText(label)).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "合成视频" })).getByText(`${label} · ${savedTemplate().name}`)).toBeTruthy();
  expect(requests.filter((item) => item.body)).toHaveLength(1);
});

// 场景：更新前的记录没有模式字段，浏览器和桌面均按 IP口播恢复，保留任务与成片。
test.each(["browser", "desktop"] as const)("旧记录按 IP口播恢复：%s", async (kind) => {
  const storage = playgroundStorage(kind);
  const { key } = await loadPlayground(apiBase());
  const old = completed();
  const legacy = { styleId: savedTemplate().template_id, task: old,
    taskStyleId: savedTemplate().template_id, taskTemplateName: savedTemplate().name,
    video: { ...old.result!, taskId: old.taskId, styleId: savedTemplate().template_id, templateName: savedTemplate().name } };
  storage.write(key, JSON.stringify(legacy));
  fetchMock.mockImplementation((async (url) => {
    expect(String(url)).toEndWith("/template");
    return jsonListResponse([savedTemplate()]);
  }) as typeof fetch);
  render(<PlaygroundWorkspace />);
  expect((await screen.findByLabelText<HTMLVideoElement>("合成视频播放器")).src).toBe(old.result!.videoUrl);
  const restored = (await loadPlayground(apiBase())).state;
  expect(restored).toEqual({ ...legacy, mode: "standard", pendingSubmission: null, taskMode: "standard", video: { ...legacy.video, mode: "standard" } });
  expect(screen.getByRole("button", { name: /IP口播/ }).getAttribute("aria-pressed")).toBe("true");
});

// 场景：断线与 503 不允许清除任务，继续查询不重发 POST；任务失败仍保留上一条成片。
test.each(["network", "503"])("查询失败可继续查询，任务失败保留最近成片：%s", async (failure) => {
  const previous = completed("old-task");
  const { key } = await loadPlayground(apiBase());
  await savePlayground(key, { ...emptyPlayground(), styleId: savedTemplate().template_id,
    taskStyleId: savedTemplate().template_id, taskTemplateName: savedTemplate().name,
    task: { ...previous, taskId: "pending", status: "processing", stage: "rendering", result: null },
    video: { ...previous.result!, mode: "standard", taskId: previous.taskId, styleId: savedTemplate().template_id, templateName: "之前的模板" } });
  let reads = 0;
  fetchMock.mockImplementation((async (url, init) => {
    expect(init?.method).not.toBe("POST");
    if (String(url).endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (++reads === 1) {
      if (failure === "network") throw new Error("测试查询不可用");
      return Response.json({ detail: "测试查询不可用" }, { status: 503 });
    }
    return Response.json({ ...previous, taskId: "pending", status: "failed", stage: "failed", result: null, error: { code: "ims_failed", stage: "rendering", message: "测试渲染失败" } });
  }) as typeof fetch);
  render(<PlaygroundWorkspace />);
  await screen.findByText(/测试查询不可用/);
  expect(screen.queryByRole("button", { name: "清除失效任务" })).toBeNull();
  expect((await loadPlayground(apiBase())).state.task?.status).toBe("processing");
  expect(screen.getByText("上一条成片")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "查询进度" }));
  await screen.findByText("测试渲染失败");
  expect(screen.getByLabelText<HTMLVideoElement>("合成视频播放器").src).toBe(previous.result!.videoUrl);
  expect(reads).toBe(2);
  expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe("失败于正在 IMS 渲染");
  // 新任务失败后没有更新的成片，保留的视频就是最新可用结果。
  expect(screen.getByText("最新成片")).toBeTruthy();
  expect(screen.queryByText("上一条成片")).toBeNull();
});

// 场景：新闻体提交和合成中锁定样本；已有成片保留原模式，没有成片时显示正在合成。
test.each([["有旧成片", true], ["没有成片", false]] as const)("提交等待中画面显示新任务：%s", async (_name, hasVideo) => {
  const old = completed("old-task");
  const { key } = await loadPlayground(apiBase());
  await savePlayground(key, { ...emptyPlayground(), styleId: savedTemplate().template_id,
    ...(hasVideo ? { task: old, taskStyleId: savedTemplate().template_id, taskTemplateName: savedTemplate().name,
      video: { ...old.result!, mode: "standard", taskId: old.taskId, styleId: savedTemplate().template_id, templateName: savedTemplate().name } } : {}) });
  let respond!: (response: Response) => void;
  fetchMock.mockImplementation((async (url) => {
    if (String(url).endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (String(url).endsWith("/playground")) return new Promise<Response>((resolve) => { respond = resolve; });
    return Response.json({ ...completed("new-task"), status: "processing", stage: "rendering", result: null });
  }) as typeof fetch);
  render(<PlaygroundWorkspace />);
  const submit = await screen.findByRole<HTMLButtonElement>("button", { name: "开始合成" });
  await waitFor(() => expect(submit.disabled).toBe(false));
  expect(screen.queryByText(hasVideo ? "最新成片" : "还没有成片")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /新闻体/ }));
  fireEvent.click(submit);
  await screen.findByRole("button", { name: "正在提交…" });
  for (const name of ["IP口播", "情景展示", "新闻体"]) expect(screen.getByRole<HTMLButtonElement>("button", { name: new RegExp(name) }).disabled).toBe(true);
  if (hasVideo) {
    expect(screen.getByText("上一条成片")).toBeTruthy();
    expect(screen.getByText("新视频合成中，完成后替换")).toBeTruthy();
  } else expect(screen.getByText("视频正在合成")).toBeTruthy();
  await waitFor(() => expect(respond).toBeFunction());
  respond(Response.json({ code: 200, data: "new-task" }));
  await waitFor(async () => expect((await loadPlayground(apiBase())).state.task?.taskId).toBe("new-task"));
  const state = (await loadPlayground(apiBase())).state;
  expect([state.mode, state.taskMode]).toEqual(["materials_silent", "materials_silent"]);
  if (hasVideo) expect(state.video?.mode).toBe("standard");
  for (const name of ["IP口播", "情景展示", "新闻体"]) expect(screen.getByRole<HTMLButtonElement>("button", { name: new RegExp(name) }).disabled).toBe(true);
  expect(screen.getByText(hasVideo ? "上一条成片" : "视频正在合成")).toBeTruthy();
});

// 场景：操练场的模板已在受理时固定，template 阶段失败是 Remotion 环境检查，显示在「生成画面与字效」步骤下。
test("模板阶段失败显示在生成画面与字效步骤", async () => {
  const { key } = await loadPlayground(apiBase());
  await savePlayground(key, { ...emptyPlayground(), styleId: savedTemplate().template_id,
    taskStyleId: savedTemplate().template_id, taskTemplateName: savedTemplate().name,
    task: { ...completed("pending"), status: "queued", stage: "queued", result: null } });
  fetchMock.mockImplementation((async (url) => {
    if (String(url).endsWith("/template")) return jsonListResponse([savedTemplate()]);
    return Response.json({ ...completed("pending"), status: "failed", stage: "queued", result: null,
      error: { code: "remotion_render_environment_unavailable", stage: "template", message: "Remotion 渲染环境不可用" } });
  }) as typeof fetch);
  render(<PlaygroundWorkspace />);
  const message = await screen.findByText("Remotion 渲染环境不可用");
  expect(screen.getByRole("progressbar").getAttribute("aria-valuetext")).toBe("失败于生成画面与字效");
  expect(message.parentElement?.textContent).toContain("生成画面与字效");
});

// 场景：旧任务 404 后由用户清除任务，保留选择与成片，重开不再查询旧任务且可以重新合成。
test.each([
  ["browser", "queued"], ["browser", "processing"], ["desktop", "queued"], ["desktop", "processing"],
] as const)("失效任务可清除并重新合成：%s / %s", async (kind, status) => {
  playgroundStorage(kind);
  const template = savedTemplate();
  const { key } = await loadPlayground(apiBase());
  const previous = { mode: "standard" as const, taskId: "previous", styleId: template.template_id, templateName: template.name,
    videoUrl: "https://media.test/previous.mp4", durationSeconds: 8 };
  await savePlayground(key, { ...emptyPlayground(), styleId: template.template_id,
    task: { ...completed("missing"), status, stage: status === "queued" ? "queued" : "rendering", result: null },
    taskStyleId: template.template_id, taskTemplateName: template.name, video: previous });
  let missingQueries = 0;
  let posts = 0;
  fetchMock.mockImplementation((async (url, init) => {
    if (String(url).endsWith("/template")) return jsonListResponse([template]);
    if (String(url).endsWith("/missing")) {
      missingQueries += 1;
      return Response.json({ detail: "合成任务不存在" }, { status: 404 });
    }
    if (init?.method === "POST") {
      posts += 1;
      return Response.json({ code: 200, data: "new-task" });
    }
    return Response.json(completed("new-task"));
  }) as typeof fetch);
  const view = render(<PlaygroundWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "清除失效任务" }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "开始合成" }).disabled).toBe(false));
  const restored = (await loadPlayground(apiBase())).state;
  expect(restored.task).toBeNull();
  expect(restored.styleId).toBe(template.template_id);
  expect(restored.video).toEqual(previous);
  expect(posts).toBe(0);
  view.unmount();
  render(<PlaygroundWorkspace />);
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "开始合成" }).disabled).toBe(false));
  expect(screen.getByLabelText<HTMLVideoElement>("合成视频播放器").src).toBe(previous.videoUrl);
  expect(missingQueries).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "开始合成" }));
  await waitFor(async () => expect((await loadPlayground(apiBase())).state.video?.taskId).toBe("new-task"));
  expect(posts).toBe(1);
});

// 场景：坏 JSON、缺字段或未知模式的记录保留到用户主动重置；重试不删除，不影响其他服务和 IMS 设置。
test.each([
  ["browser", "{"], ["browser", '{"styleId":"saved"}'],
  ["desktop", "{"], ["desktop", '{"styleId":"saved"}'],
  ["browser", JSON.stringify({ ...emptyPlayground(), mode: "unknown" })],
  ["desktop", JSON.stringify({ ...emptyPlayground(), taskMode: "unknown" })],
  ["browser", JSON.stringify({ ...emptyPlayground(), video: { mode: "unknown" } })],
] as const)("损坏记录可主动重置：%s / %s", async (kind, serialized) => {
  const storage = playgroundStorage(kind);
  const { key } = await loadPlayground(apiBase());
  storage.write(key, serialized);
  storage.write("$playground:other", "untouched");
  fetchMock.mockImplementation((async (url) => {
    expect(String(url)).toEndWith("/template");
    return jsonListResponse([savedTemplate()]);
  }) as typeof fetch);
  const view = render(<PlaygroundWorkspace />);
  await screen.findByText(/无法恢复操练场/);
  expect(storage.read(key)).toBe(serialized);
  expect((await templateRadio()).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "重试读取" }));
  await screen.findByText(/无法恢复操练场/);
  expect(storage.read(key)).toBe(serialized);
  fireEvent.click(screen.getByRole("button", { name: "重置操练场记录" }));
  await waitFor(async () => expect((await templateRadio()).disabled).toBe(false));
  expect((await loadPlayground(apiBase())).state).toEqual(emptyPlayground());
  expect(storage.read("$playground:other")).toBe("untouched");
  expect(storage.settings.ims).toEqual({ region: "keep" });
  view.unmount();
  render(<PlaygroundWorkspace />);
  await selectTemplate();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "开始合成" }).disabled).toBe(false);
  expect(screen.queryByText(/无法恢复操练场/)).toBeNull();
});

// 场景：重置写入失败时保留原记录与禁用状态，明确报错；存储恢复后可以再次重置。
test("重置写入失败可再次尝试", async () => {
  let serialized = "{";
  let writable = false;
  mockDesktop(async (command, args) => {
    expect(command).toBe("local_settings");
    if (args.id) {
      expect(args.id).toBe("$playground:embedded");
      if (!writable) throw new Error("测试存储不可写");
      serialized = String((args.values as Record<string, unknown>).state);
    }
    return { "$playground:embedded": { state: serialized } };
  });
  fetchMock.mockResolvedValue(jsonListResponse([savedTemplate()]));
  render(<PlaygroundWorkspace />);
  await screen.findByText(/无法恢复操练场/);
  fireEvent.click(screen.getByRole("button", { name: "重置操练场记录" }));
  await screen.findByText(/无法重置操练场：测试存储不可写/);
  expect(serialized).toBe("{");
  expect((await templateRadio()).disabled).toBe(true);
  writable = true;
  fireEvent.click(screen.getByRole("button", { name: "重置操练场记录" }));
  await waitFor(async () => expect((await templateRadio()).disabled).toBe(false));
});

// 场景：设置文件暂时读不到时只提供重试，不猜作用域或重置整个设置；读取恢复后原选择仍在。
test("本地读取失败可重试且不显示重置入口", async () => {
  let reads = 0;
  mockDesktop(async (command, args) => {
    expect(command).toBe("local_settings");
    expect(args.id).toBeUndefined();
    if (++reads === 1) throw new Error("测试读取失败");
    return { "$playground:embedded": { state: JSON.stringify({ ...emptyPlayground(), styleId: savedTemplate().template_id }) } };
  });
  fetchMock.mockResolvedValue(jsonListResponse([savedTemplate()]));
  render(<PlaygroundWorkspace />);
  await screen.findByText(/无法恢复操练场：测试读取失败/);
  expect(screen.queryByRole("button", { name: "重置操练场记录" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试读取" }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "开始合成" }).disabled).toBe(false));
  await waitFor(async () => expect((await templateRadio()).checked).toBe(true));
});

// 场景：恢复进行中任务时显示阶段；状态推进不会额外查询，15 秒轮询与手动查询串行，成功后停止轮询。
test("展示 IMS 渲染进度，15 秒自动查询并支持手动刷新", async () => {
  const task: CompositionTask = { ...completed(), status: "queued", stage: "queued", result: null };
  const { key } = await loadPlayground(apiBase());
  await savePlayground(key, { ...emptyPlayground(), task });
  const pending = Promise.withResolvers<Response>();
  let reads = 0;
  fetchMock.mockImplementation((async (url, init) => {
    expect(init?.method).not.toBe("POST");
    if (String(url).endsWith("/template")) return jsonListResponse([savedTemplate()]);
    expect(String(url)).toEndWith(`/video-compositions/${task.taskId}`);
    reads += 1;
    return reads < 3 ? Response.json({ ...task, status: "processing", stage: reads === 1 ? "rendering" : "uploading" }) : reads === 3 ? pending.promise : Response.json(completed());
  }) as typeof fetch);
  jest.useFakeTimers();
  const view = render(<PlaygroundWorkspace />);
  try {
    await act(async () => {});
    expect(reads).toBe(1);
    expect(screen.getByRole("status").textContent).toBe("正在 IMS 渲染");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("4");
    await act(async () => { jest.advanceTimersByTime(14_999); });
    expect(reads).toBe(1);
    await act(async () => { jest.advanceTimersByTime(1); });
    expect(reads).toBe(2);
    expect(screen.getByRole("status").textContent).toBe("正在获取成片并转存 ZOS");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("5");
    fireEvent.click(screen.getByRole("button", { name: "查询进度" }));
    await act(async () => {});
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "查询中…" }).disabled).toBe(true);
    await act(async () => { jest.advanceTimersByTime(30_000); });
    expect(reads).toBe(3);
    await act(async () => { pending.resolve(Response.json(completed())); });
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("6");
    expect(screen.getByLabelText<HTMLVideoElement>("合成视频播放器").src).toBe(completed().result!.videoUrl);
    await act(async () => { jest.advanceTimersByTime(30_000); });
    expect(reads).toBe(3);
    fireEvent.click(screen.getByRole("button", { name: "查询进度" }));
    await act(async () => {});
    expect(reads).toBe(4);
  } finally {
    view.unmount();
    jest.useRealTimers();
  }
});

// 场景：旧服务缺少新样本时展示 409，保留模式与模板，不回退到 IP口播或重发任务。
test.each([["materials_voice", "情景展示"], ["materials_silent", "新闻体"]] as const)("未初始化保留选择：%s", async (mode, label) => {
  const posts: unknown[] = [];
  fetchMock.mockImplementation((async (url, init) => {
    if (String(url).endsWith("/template")) return jsonListResponse([savedTemplate()]);
    posts.push(JSON.parse(String(init?.body)));
    return Response.json({ detail: "该模式的操练场样本尚未初始化" }, { status: 409 });
  }) as typeof fetch);
  render(<PlaygroundWorkspace />);
  await selectTemplate();
  fireEvent.click(screen.getByRole("button", { name: new RegExp(label) }));
  fireEvent.click(screen.getByRole("button", { name: "开始合成" }));
  await screen.findByText(/该模式的操练场样本尚未初始化/);
  expect((await templateRadio()).checked).toBe(true);
  expect((await loadPlayground(apiBase())).state.styleId).toBe(savedTemplate().template_id);
  expect((await loadPlayground(apiBase())).state.mode).toBe(mode);
  expect(posts).toEqual([{ mode, styleId: savedTemplate().template_id, requestId: expect.any(String) }]);
  expect((await loadPlayground(apiBase())).state.pendingSubmission).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /IP口播/ }).disabled).toBe(false);
});

// 场景：POST 已受理但响应丢失、损坏或为 503，重开仍手动复用同一 ID；确认后下一次合成才换 ID。
test.each([
  ["browser", "network"], ["desktop", "network"], ["browser", "invalid"], ["browser", "503"],
] as const)("未确认提交可恢复重试：%s / %s", async (kind, failure) => {
  playgroundStorage(kind);
  const posts: { mode: string; styleId: string; requestId: string }[] = [];
  fetchMock.mockImplementation((async (url, init) => {
    if (String(url).endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (String(url).endsWith("/playground")) {
      const body = JSON.parse(String(init?.body));
      posts.push(body);
      expect((await loadPlayground(apiBase())).state.pendingSubmission?.requestId).toBe(body.requestId);
      if (posts.length === 1) {
        if (failure === "network") throw new Error("响应已丢失");
        return Response.json(failure === "503" ? { detail: "响应已丢失" } : {}, { status: failure === "503" ? 503 : 200 });
      }
      return Response.json({ data: `task-${posts.length}` });
    }
    return Response.json(completed(`task-${posts.length}`));
  }) as typeof fetch);
  const view = render(<PlaygroundWorkspace />);
  await selectTemplate();
  fireEvent.click(screen.getByRole("button", { name: /情景展示/ }));
  fireEvent.click(screen.getByRole("button", { name: "开始合成" }));
  await screen.findByRole("button", { name: "重试提交" });
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ mode: "materials_voice", requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /新闻体/ }).disabled).toBe(true);
  view.unmount();
  render(<PlaygroundWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "重试提交" }));
  await waitFor(async () => expect((await loadPlayground(apiBase())).state.video?.taskId).toBe("task-2"));
  expect(posts[1]).toEqual(posts[0]);
  expect((await loadPlayground(apiBase())).state.pendingSubmission).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "开始合成" }));
  await waitFor(async () => expect((await loadPlayground(apiBase())).state.video?.taskId).toBe("task-3"));
  expect(posts[2].requestId).not.toBe(posts[0].requestId);
});

// 场景：请求 ID 无法落盘时不提交，防止响应丢失后无从恢复已创建的任务。
test("提交记录保存失败时不发送 POST", async () => {
  const initial = { ...emptyPlayground(), styleId: savedTemplate().template_id };
  mockDesktop(async (_command, args) => {
    if (args.id) throw new Error("存储已满");
    return { "$playground:embedded": { state: JSON.stringify(initial) } };
  });
  fetchMock.mockImplementation((async (url) => {
    expect(String(url)).toEndWith("/template");
    return jsonListResponse([savedTemplate()]);
  }) as typeof fetch);
  render(<PlaygroundWorkspace />);
  const submit = await screen.findByRole<HTMLButtonElement>("button", { name: "开始合成" });
  await waitFor(() => expect(submit.disabled).toBe(false));
  fireEvent.click(submit);
  await screen.findByText(/当前状态未保存：存储已满/);
  expect((await loadPlayground(apiBase())).state.pendingSubmission).toBeNull();
});

// 场景：storage 事件到达前提交或改选，必须保留另一标签页刚保存的模式，恢复后再由用户提交。
test.each(["submit", "select"])("旧标签页不能覆盖新选择：%s", async (action) => {
  const { key } = await loadPlayground(apiBase());
  await savePlayground(key, { ...emptyPlayground(), styleId: savedTemplate().template_id });
  const posts: { mode: string }[] = [];
  fetchMock.mockImplementation((async (url, init) => {
    if (String(url).endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (String(url).endsWith("/playground")) { posts.push(JSON.parse(String(init?.body))); return Response.json({ data: "new-task" }); }
    return Response.json(completed("new-task"));
  }) as typeof fetch);
  render(<PlaygroundWorkspace />);
  const submit = await screen.findByRole<HTMLButtonElement>("button", { name: "开始合成" });
  await waitFor(() => expect(submit.disabled).toBe(false));
  const newer = { ...emptyPlayground(), styleId: savedTemplate().template_id, mode: "materials_silent" as const };
  localStorage.setItem(key, JSON.stringify(newer));
  fireEvent.click(action === "submit" ? submit : screen.getByRole("button", { name: /情景展示/ }));
  await screen.findByText(/其他页面已更新操练场/);
  expect((await loadPlayground(apiBase())).state).toEqual(newer);
  expect(posts).toHaveLength(0);
  expect(screen.getByRole("button", { name: /新闻体/ }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "开始合成" }));
  await waitFor(async () => expect((await loadPlayground(apiBase())).state.video?.taskId).toBe("new-task"));
  expect(posts[0].mode).toBe("materials_silent");
});

// 场景：另一标签页完成当前任务或换成新任务，旧查询迟到不能回退任务或覆盖最近成片。
test.each(["same-task", "new-task"])("跨标签页同步丢弃迟到查询：%s", async (taskId) => {
  const { key } = await loadPlayground(apiBase());
  await savePlayground(key, { ...emptyPlayground(), task: { ...completed("same-task"), status: "processing", result: null } });
  const query = Promise.withResolvers<Response>();
  fetchMock.mockImplementation((async (url) => String(url).endsWith("/template") ? jsonListResponse([savedTemplate()]) : query.promise) as typeof fetch);
  const view = render(<PlaygroundWorkspace />);
  await screen.findByRole("button", { name: "查询中…" });
  const newer = { ...emptyPlayground(), mode: "materials_silent" as const, taskMode: "materials_silent" as const,
    task: completed(taskId), video: { ...completed(taskId).result!, taskId, mode: "materials_silent" as const, styleId: "new-style", templateName: "新模板" } };
  localStorage.setItem(key, JSON.stringify(newer));
  if (taskId === "same-task") {
    fireEvent(window, new StorageEvent("storage", { key, storageArea: localStorage }));
    await screen.findByText("新闻体 · 新模板");
  }
  await act(async () => { query.resolve(Response.json({ ...completed("same-task"), status: "processing", stage: "rendering", result: null })); });
  await screen.findByText("新闻体 · 新模板");
  expect((await loadPlayground(apiBase())).state).toEqual(newer);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "查询进度" }).disabled).toBe(false);
  view.unmount();
});

// 场景：桌面重启端口变化仍读取同一份原生记录，远程后端用独立记录，保存失败会被调用方看到。
test("桌面记录跨内置端口恢复并隔离远程服务", async () => {
  const settings: Record<string, Record<string, unknown>> = {};
  let fail = false;
  mockDesktop(async (command, args) => {
    expect(command).toBe("local_settings");
    if (args.id) {
      if (fail) throw new Error("磁盘不可写");
      settings[String(args.id)] = args.values as Record<string, unknown>;
    }
    return structuredClone(settings);
  });
  const first = await loadPlayground("http://localhost:10001");
  const saved = { ...emptyPlayground(), mode: "materials_voice" as const, styleId: "saved-style" };
  await savePlayground(first.key, saved);
  expect((await loadPlayground("http://localhost:10002")).state).toEqual(saved);
  settings.$client = { api_url: "https://remote.test" };
  expect((await loadPlayground("https://remote.test")).state).toEqual(emptyPlayground());
  fail = true;
  await expect(savePlayground(first.key, emptyPlayground())).rejects.toThrow("磁盘不可写");
});

// 场景：切换后端不会把旧服务的视频显示为新服务结果。
test("后端切换恢复各自的选择", async () => {
  const original = apiBase();
  fetchMock.mockImplementation((async (_url) => jsonListResponse([savedTemplate()])) as typeof fetch);
  const { key } = await loadPlayground(original);
  await savePlayground(key, { ...emptyPlayground(), mode: "materials_silent", styleId: savedTemplate().template_id });
  const view = render(<PlaygroundWorkspace />);
  await waitFor(async () => expect((await templateRadio()).checked).toBe(true));
  expect(screen.getByRole("button", { name: /新闻体/ }).getAttribute("aria-pressed")).toBe("true");
  try {
    setApiBase("https://other-backend.test");
    view.rerender(<PlaygroundWorkspace />);
    // 切换瞬间会先清空选择；等新服务的记录读完、列表可选后再断言，避免旧选择迟到恢复也被放过。
    const radio = await templateRadio();
    await waitFor(() => expect(radio.disabled).toBe(false));
    expect(radio.checked).toBe(false);
    expect(screen.getByRole("button", { name: /IP口播/ }).getAttribute("aria-pressed")).toBe("true");
  } finally {
    setApiBase(original);
  }
});
