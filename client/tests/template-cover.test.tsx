/** 验证编辑器异步封面、固定 PNG 地址、版本重新读取及内存重传。运行 bun run test tests/template-cover.test.tsx。 */
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { Tooltip } from "radix-ui";
import { TemplateCard, TemplateCover } from "@/components/studio/home/TemplateCard";
import { TemplateCollection, TemplateHome } from "@/features/templates/TemplateHome";
import { deleteTemplate, hasCoverBlob, publishCover, readTemplateCover } from "@/features/templates/api";
import { captureCoverFrame } from "@/features/templates/coverCapture";
import * as capture from "@/features/templates/homeCoverCapture";
import * as media from "@/features/templates/media";
import * as tab from "@/features/templates/coverCapture";
import { apiBase, setApiBase } from "@/lib/api-base";
import { updateBlockers } from "@/lib/update-guard";
import { TemplateWorkspace, type EditingState } from "@/features/templates/TemplateWorkspace";
import { fetchMock } from "./setup";
import { emptySpriteCatalog, jsonListResponse, jsonTemplateResponse, sampleMedia, savedTemplate, templateSummary } from "./fixtures";

const originalObserver = globalThis.IntersectionObserver;
afterEach(() => { globalThis.IntersectionObserver = originalObserver; });

// 场景：第一版还在截取时再次保存，旧图迟到不能上传。新版上传失败后只重传图片，切换模板后回执不改新草稿。
test.each([false, true])("连续保存只发布最新封面，重试不阻塞切换模板（复用修订 %s）", async reuse => {
  const template = { ...savedTemplate(), template_id: "editor-cover" };
  const other = { ...savedTemplate(), name: "下一张模板", template_id: "next-cover" };
  const frames: { signal: AbortSignal; finish: (blob: Blob) => void }[] = [];
  const uploads: string[] = [];
  const source = await media.coverSource(sampleMedia);
  let saves = 0, finishUpload!: (response: Response) => void;
  spyOn(media, "readPreviewVideos").mockResolvedValue(sampleMedia);
  spyOn(tab, "requestCoverTab").mockResolvedValue(undefined);
  spyOn(capture, "capturePreviewCover").mockImplementation((_, signal) =>
    new Promise(resolve => frames.push({ signal, finish: resolve })));
  fetchMock.mockImplementation((async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/sprites") return emptySpriteCatalog();
    if (init?.method === "POST") {
      saves++;
      const revision = "saved-" + (reuse ? 2 : saves);
      return jsonTemplateResponse({ ...template, cover: { source, revision, publishedRevision: "", url: "" } }, "save");
    }
    if (init?.method === "PUT") {
      uploads.push(path);
      if (uploads.length === 1) return new Response(null, { status: 503 });
      return new Promise<Response>(resolve => { finishUpload = resolve; });
    }
    return jsonTemplateResponse(path.endsWith(other.template_id) ? other : template, "get");
  }) as typeof fetch);
  const view = render(<TemplateWorkspace selection={{ templateId: template.template_id }} onHome={() => {}} />);
  const title = await view.findByLabelText("示例文字");
  for (const version of [1, 2]) {
    fireEvent.change(title, { target: { value: "标题 " + version } });
    fireEvent.click(view.getByRole("button", { name: "保存模板" }));
    await waitFor(() => expect(frames).toHaveLength(version));
    expect(view.getByText("已保存")).toBeTruthy();
    expect(view.getByText("封面更新中…")).toBeTruthy();
    expect(view.queryByText(/封面更新失败/)).toBeNull();
  }
  expect(frames[0].signal.aborted).toBe(true);
  await act(async () => frames[0].finish(new Blob(["old"])));
  expect(uploads).toEqual([]);
  expect(view.getByText("封面更新中…")).toBeTruthy();
  expect(updateBlockers()).toContain("模板正在处理");
  await act(async () => frames[1].finish(new Blob(["new"])));
  await view.findByText(/封面更新失败.*503/);
  fireEvent.click(view.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(uploads).toEqual(Array(2).fill("/template/editor-cover/cover/saved-2")));
  expect(frames).toHaveLength(2);
  expect(saves).toBe(2);
  view.rerender(<TemplateWorkspace selection={{ templateId: other.template_id }} onHome={() => {}} />);
  await view.findByText(other.name);
  fireEvent.change(view.getByLabelText("示例文字"), { target: { value: "继续编辑" } });
  await act(async () => finishUpload(Response.json({ url: "new.png", revision: "saved-2" })));
  expect(view.getByLabelText("模板名称").textContent).toBe(other.name);
  expect((view.getByLabelText("示例文字") as HTMLInputElement).value).toBe("继续编辑");
  expect(view.getByText("有未保存的修改")).toBeTruthy();
  expect(updateBlockers()).not.toContain("模板正在处理");
});

// 场景：两个模板返回相同的修订号，主页只标记正在更新的模板，另一张的重试入口仍可用。
test("模板间的封面进度互不影响", async () => {
  const cover = { source: await media.coverSource(sampleMedia), revision: "shared", publishedRevision: "", url: "" };
  const first = { ...savedTemplate(), template_id: "first", cover };
  const second = { ...first, name: "另一张", template_id: "second" };
  let editing: EditingState | null = null;
  let finish!: (blob: Blob) => void;
  spyOn(media, "readPreviewVideos").mockResolvedValue(sampleMedia);
  spyOn(tab, "requestCoverTab").mockResolvedValue(undefined);
  spyOn(capture, "capturePreviewCover").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  fetchMock.mockImplementation((async (url, init) => {
    if (init?.method === "PUT") return new Response(null, { status: 409 });
    return jsonTemplateResponse(String(url).endsWith("/first") ? first : second, "get");
  }) as typeof fetch);
  const workspace = (templateId: string) => <TemplateWorkspace selection={{ templateId }} onHome={() => {}} onEditingState={state => { editing = state; }} />;
  const view = render(workspace(first.template_id));
  await view.findByLabelText("示例文字");
  fireEvent.click(view.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(finish).toBeDefined());
  view.rerender(workspace(second.template_id));
  await view.findByText(second.name);
  const collection = { templates: [first, second].map(templateSummary), loading: false, error: "", refresh() {} };
  const home = render(<TemplateCollection editing={editing} collection={collection} onCreate={() => {}} onSelect={() => {}} />);
  const cards = within(home.container).getAllByRole("article");
  expect(cards[0].textContent).toContain("封面更新中");
  expect(cards[1].textContent).toContain("封面更新失败");
  await act(async () => finish(new Blob(["first"])));
  expect(within(view.container).getByText("封面更新失败")).toBeTruthy();
});

// 场景：保存说明先在服务端完成，响应却晚于同修订封面的成功回执，不能把封面恢复成未发布。
test("迟到的说明保存不会撤销同版封面的成功状态", async () => {
  const cover = { source: await media.coverSource(sampleMedia), revision: "metadata", publishedRevision: "", url: "" };
  const template = { ...savedTemplate(), template_id: "rename", cover };
  let save!: (response: Response) => void, upload!: (response: Response) => void;
  spyOn(media, "readPreviewVideos").mockResolvedValue(sampleMedia);
  spyOn(tab, "requestCoverTab").mockResolvedValue(undefined);
  spyOn(capture, "capturePreviewCover").mockResolvedValue(new Blob(["cover"]));
  fetchMock.mockImplementation((async (url, init) => {
    if (String(url).endsWith("/api/sprites")) return emptySpriteCatalog();
    if (init?.method === "PUT") return new Promise<Response>(resolve => { upload = resolve; });
    if (init?.method === "POST") return new Promise<Response>(resolve => { save = resolve; });
    return jsonTemplateResponse(template, "get");
  }) as typeof fetch);
  const view = render(<TemplateWorkspace selection={{ templateId: template.template_id }} onHome={() => {}} />);
  await view.findByLabelText("示例文字");
  fireEvent.click(view.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(upload).toBeDefined());
  fireEvent.click(view.getByRole("button", { name: "编辑模板描述" }));
  const field = view.getByLabelText("模板描述");
  fireEvent.change(field, { target: { value: "新说明" } });
  fireEvent.blur(field);
  await waitFor(() => expect(save).toBeDefined());
  await act(async () => upload(Response.json({ revision: cover.revision, url: "cover.png" })));
  await act(async () => save(jsonTemplateResponse({ ...template, description: "新说明" }, "save")));
  expect(view.getByLabelText("模板描述").textContent).toBe("新说明");
  expect(view.container.textContent).not.toContain("封面更新失败");
});

// 场景：在编辑器取帧期间回主页刷新，列表仍要同步，但同一修订无须二次读取详情或申请标签页。
test("主页刷新跳过编辑器正在发布的修订", async () => {
  const cover = { source: "builtin", revision: "saving", publishedRevision: "", url: "" };
  const item = { ...savedTemplate(), template_id: "busy", cover };
  const editing = { id: item.template_id, name: item.name, dirty: false, pendingCovers: new Map([[item.template_id, cover.revision]]) };
  fetchMock.mockImplementation((async url => String(url).endsWith("/template") ? jsonListResponse([item]) : jsonTemplateResponse(item, "get")) as typeof fetch);
  const view = render(<Tooltip.Provider><TemplateHome onSelect={() => {}} onOpenRemotion={() => {}} editing={editing} /></Tooltip.Provider>);
  await view.findByText("封面更新中…");
  const refresh = view.getByRole("button", { name: "刷新模板及封面" });
  fireEvent.click(refresh);
  await waitFor(() => expect(refresh.hasAttribute("disabled")).toBe(false));
  expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(["/template", "/template"]);
  expect(view.queryByText("共享当前标签页以补截封面")).toBeNull();
});

// 场景：原模板没有可核对的视频来源，即使当前预览已加载，也必须先明确选择视频并保存。
test("来源不可用时重试不申请共享或上传当前预览", async () => {
  const cover = { source: "unavailable", revision: "unknown", publishedRevision: "", url: "" };
  const template = { ...savedTemplate(), template_id: "missing-original", cover };
  const read = spyOn(media, "readPreviewVideos").mockResolvedValue(sampleMedia);
  const request = spyOn(tab, "requestCoverTab").mockResolvedValue(undefined);
  const frame = spyOn(capture, "capturePreviewCover").mockResolvedValue(new Blob(["preview"]));
  fetchMock.mockResolvedValueOnce(jsonTemplateResponse(template, "get"));
  const view = render(<TemplateWorkspace selection={{ templateId: template.template_id }} onHome={() => {}} />);
  await waitFor(() => expect(read).toHaveBeenCalled());
  fireEvent.click(view.getByRole("button", { name: "重试" }));
  await view.findByRole("button", { name: "重试" });
  expect(frame).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(view.getByText(/选择原视频并保存/)).toBeTruthy();
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
  // 即使原视频与自动加载的地址相同，手动确认后也能保存可核对的新来源。
  fireEvent.click(view.getByRole("button", { name: "加载预览视频" }));
  fireEvent.click(view.getByRole("button", { name: "加载" }));
  await view.findByText("有未保存的修改");
  const restored = { ...cover, revision: "restored", source: await media.coverSource(sampleMedia) };
  fetchMock.mockResolvedValueOnce(jsonTemplateResponse({ ...template, cover: restored }, "save"))
    .mockResolvedValueOnce(Response.json({ revision: restored.revision, url: "restored.png" }));
  fireEvent.click(view.getByRole("button", { name: "保存模板" }));
  await waitFor(() => expect(frame).toHaveBeenCalledTimes(1));
  expect(String(fetchMock.mock.calls.at(-1)![0])).toEndWith("/missing-original/cover/restored");
});

// 场景：在编辑器保留旧服务模板时更换地址，重试不能借用新服务的相同模板 ID。
test("切换服务后不能向新服务重试旧模板封面", async () => {
  const original = apiBase();
  const cover = { source: await media.coverSource(sampleMedia), revision: "old", publishedRevision: "", url: "" };
  const template = { ...savedTemplate(), template_id: "original-service", cover };
  const read = spyOn(media, "readPreviewVideos").mockResolvedValue(sampleMedia);
  const request = spyOn(tab, "requestCoverTab").mockResolvedValue(undefined);
  spyOn(capture, "capturePreviewCover").mockResolvedValue(new Blob(["original"]));
  fetchMock.mockResolvedValueOnce(jsonTemplateResponse(template, "get"));
  const selection = { templateId: template.template_id };
  const view = render(<TemplateWorkspace selection={selection} onHome={() => {}} />);
  try {
    await waitFor(() => expect(read).toHaveBeenCalled());
    setApiBase("https://other.example");
    view.rerender(<TemplateWorkspace selection={selection} onHome={() => {}} />);
    fireEvent.click(view.getByRole("button", { name: "重试" }));
    await view.findByRole("button", { name: "重试" });
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(view.getByText(/服务地址已切换/)).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "保存模板" }));
    expect(view.getByText(/请在原服务保存当前模板/)).toBeTruthy();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    fetchMock.mockResolvedValueOnce(jsonTemplateResponse({ ...template, name: "另一服务的同 ID 模板" }, "get"));
    view.rerender(<TemplateWorkspace selection={{ ...selection }} onHome={() => {}} />);
    await view.findByText("另一服务的同 ID 模板");
  } finally { view.unmount(); setApiBase(original); }
});

// 场景：旧主页补图晚于新修订的上传失败返回，旧任务不能替换新 PNG，重试也不能重新取帧。
test("迟到的补图不会清除较新修订的待传图片", async () => {
  const id = "late-backfill";
  let finish!: (blob: Blob) => void;
  const backfill = publishCover(id, "old", () => new Promise(resolve => { finish = resolve; }), true);
  fetchMock.mockImplementation((async url => new Response(null, { status: String(url).endsWith("/old") ? 409 : 503 })) as typeof fetch);
  await expect(publishCover(id, "new", async () => new Blob(["saved"]))).rejects.toThrow("503");
  finish(new Blob(["old"]));
  await expect(backfill).rejects.toThrow();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(hasCoverBlob(id, "new")).toBe(true);
  fetchMock.mockResolvedValueOnce(Response.json({ url: "new.png", revision: "new" }));
  await publishCover(id, "new", undefined);
  const form = fetchMock.mock.calls.at(-1)![1]!.body as FormData;
  expect(await (form.get("file") as File).text()).toBe("saved");
  expect(form.has("refresh")).toBe(false);
});

// 场景：截取期间切换服务，不能将前一个服务的模板图片发往新地址。
test("后台封面只允许上传到保存模板的服务", async () => {
  const original = apiBase();
  try {
    await expect(publishCover("switched", "old", async () => {
      setApiBase("https://other.example");
      return new Blob(["old"]);
    })).rejects.toThrow("服务地址已切换");
    expect(fetchMock).not.toHaveBeenCalled();
  } finally { setApiBase(original); }
});

// 场景：删除回执跨越服务切换，清理的是发出删除请求时的服务，另一个服务的同 ID 图片仍可重传。
test("迟到的删除回执只释放原服务的封面缓存", async () => {
  const original = apiBase(), id = "deleted-on-first";
  let finish!: (response: Response) => void;
  try {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(publishCover(id, "one", async () => new Blob(["one"]))).rejects.toThrow();
    fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    const deleted = deleteTemplate(id);
    setApiBase("https://other.example");
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(publishCover(id, "two", async () => new Blob(["two"]))).rejects.toThrow();
    finish(new Response(null, { status: 204 }));
    await deleted;
    expect(hasCoverBlob(id, "two")).toBe(true);
    fetchMock.mockResolvedValueOnce(Response.json({ revision: "two", url: "two.png" }));
    await publishCover(id, "two", undefined);
    setApiBase(original);
    expect(hasCoverBlob(id, "one")).toBe(false);
  } finally { setApiBase(original); }
});

// 场景：浏览器同时授权两个模板，后一次授权及释放不能让仍在取帧的第一条流失去标签页身份。
test("重叠的标签页共享在最后一个任务结束时释放句柄", async () => {
  const devices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  let handle = "";
  const stop = mock(() => {});
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
    setCaptureHandleConfig: (config: { handle: string }) => { handle = config.handle; },
    getDisplayMedia: async () => {
      const track = { readyState: "live", getCaptureHandle: () => ({ handle }), stop };
      return { getVideoTracks: () => [track], getTracks: () => [track] };
    },
  } });
  let first: MediaStream | undefined, second: MediaStream | undefined;
  try {
    first = await tab.requestCoverTab();
    const original = handle;
    expect(original).not.toBe("");
    second = await tab.requestCoverTab();
    tab.releaseCoverTab(second);
    second = undefined;
    expect(handle).toBe(original);
  } finally {
    tab.releaseCoverTab(first);
    tab.releaseCoverTab(second);
    if (devices) Object.defineProperty(navigator, "mediaDevices", devices);
    else Reflect.deleteProperty(navigator, "mediaDevices");
  }
  expect(handle).toBe("");
  expect(stop).toHaveBeenCalledTimes(2);
});

// 场景：连续网格仅下载临近视口的封面，离开后释放 URL，迟到响应不恢复图片；返回复用下载缓存。
test("连续网格按可见性加载和释放封面", async () => {
  const observers: { callback: IntersectionObserverCallback; element?: Element; disconnected: boolean }[] = [];
  /** 手动驱动每张封面的可见性，并记录卸载是否清理观察者。 */
  globalThis.IntersectionObserver = class {
    private entry: (typeof observers)[number];
    constructor(callback: IntersectionObserverCallback) { this.entry = { callback, disconnected: false }; observers.push(this.entry); }
    observe(element: Element) { this.entry.element = element; }
    disconnect() { this.entry.disconnected = true; }
  } as unknown as typeof IntersectionObserver;
  const created = spyOn(URL, "createObjectURL");
  const revoked = spyOn(URL, "revokeObjectURL");
  const templates = Array.from({ length: 36 }, (_, index) => ({ ...templateSummary(savedTemplate()),
    template_id: `lazy-${index}`, name: `滚动 ${index}`,
    cover: { url: "https://images.test/lazy.png", source: "builtin", revision: "a", publishedRevision: "a" },
  }));
  const collection = { templates, loading: false, error: "", refresh() {} };
  const props = { collection, query: "滚动", onCreate() {}, onSelect() {} };
  const view = render(<TemplateCollection {...props} />);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(observers).toHaveLength(36);
  /** 只推进指定卡片的可见性，避免把所有卡片当成同时进入视口。 */
  const intersect = (index: number, visible: boolean) => act(async () => observers[index].callback([
    { isIntersecting: visible, target: observers[index].element } as IntersectionObserverEntry,
  ], {} as IntersectionObserver));
  fetchMock.mockResolvedValueOnce(new Response("first PNG"));
  await intersect(0, true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const firstUrl = view.container.querySelector("img")!.src;
  await intersect(0, false);
  expect(view.container.querySelector("img")).toBeNull();
  expect(revoked).toHaveBeenCalledWith(firstUrl);
  await intersect(0, true);
  expect(view.container.querySelector("img")).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  let finish!: (value: Response) => void;
  fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  await intersect(1, true);
  await intersect(1, false);
  const count = created.mock.calls.length;
  await act(async () => finish(new Response("late PNG")));
  expect(created).toHaveBeenCalledTimes(count);

  await intersect(0, false);
  view.rerender(<TemplateCollection {...props} collection={{ ...collection, templates: templates.map(item => ({
    ...item, cover: { ...item.cover, revision: "b", publishedRevision: "b" },
  })) }} />);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  fetchMock.mockResolvedValueOnce(new Response("new PNG"));
  await intersect(0, true);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(view.container.querySelector("img")).toBeTruthy();
  view.unmount();
  expect(observers.every(entry => entry.disconnected)).toBe(true);
  expect(revoked.mock.calls).toHaveLength(created.mock.calls.length);
});

// 模拟 SDK 报告定位完成后逐层绘制。前一帧及仅画完一层都不能放行截图。
test("预览已到一秒仍须等同一次绘制中的标题和字幕", async () => {
  const view = render(<div data-cover-ready="true" data-cover-time="0" data-cover-text-layers="2" data-cover-layers="0">
    <div className="template-preview-frame"><div className="template-preview-player"><iframe /></div></div>
  </div>);
  const frame = view.container.querySelector<HTMLElement>(".template-preview-frame")!;
  const doc = frame.querySelector("iframe")!.contentDocument!;
  const canvas = doc.createElement("canvas");
  canvas.id = "subtitle-canvas"; doc.body.append(canvas);
  const clear = mock(() => {}), draw = mock(() => {});
  const ctx = { clearRect: clear, drawImage: draw };
  Object.defineProperty(canvas, "getContext", { value: () => ctx });
  const snapshot = mock(async () => "PNG");
  const seeking = captureCoverFrame(frame, seconds => { frame.parentElement!.dataset.coverTime = String(seconds); }, snapshot);
  await waitFor(() => expect(frame.parentElement!.dataset.coverTime).toBe("1"));
  ctx.drawImage(); ctx.clearRect(); ctx.drawImage();
  // 冷启动超过 60 秒，只有第二层的实际位图到达后才能返回 PNG。
  const clock = spyOn(performance, "now").mockReturnValue(performance.now() + 65_000);
  try {
    await new Promise(done => setTimeout(done, 100));
    expect(snapshot).not.toHaveBeenCalled();
    ctx.drawImage();
    expect(await seeking).toBe("PNG");
  } finally { clock.mockRestore(); }
  expect(ctx.drawImage).toBe(draw);
  expect(ctx.clearRect).toBe(clear);
});

// 操作系统异步读取 WebView；在此期间时间线变动，刚返回的图片不能发布。
test("原生快照返回时仍须位于完整的目标帧", async () => {
  const view = render(<div data-cover-ready="true" data-cover-time="0" data-cover-text-layers="0" data-cover-layers="0"><div /></div>);
  const stage = view.container.firstElementChild as HTMLElement;
  const frame = stage.firstElementChild as HTMLElement;
  await expect(captureCoverFrame(frame, t => { stage.dataset.coverTime = String(t); }, async () => {
    stage.dataset.coverTime = "0";
    return "过期 PNG";
  })).rejects.toThrow("截图期间预览已变化");
});

// 服务端重建旧包失败时可能继续提供旧播放器；它已经画好的参数不能充当封面帧回执。
test("旧字效宿主无法确认定位时保留旧封面", async () => {
  const view = render(<div data-cover-ready="true" data-cover-time="0" data-cover-text-layers="0" data-cover-layers="1">
    <div className="template-preview-frame"><iframe sandbox="allow-scripts" data-cover-at="1" data-cover-painted="true" data-cover-seek-supported="false" /></div>
  </div>);
  const frame = view.container.querySelector<HTMLElement>(".template-preview-frame")!;
  await expect(captureCoverFrame(frame, seconds => { frame.parentElement!.dataset.coverTime = String(seconds); }, async () => {}))
    .rejects.toThrow("字效预览包不支持封面定位");
});

// 保存后立刻返回主页时，正在绘制的封面要与失败区分；同步入口仍集中在搜索框旁。
test("主页区分封面更新中和失败，恢复后不再显示提示", async () => {
  const template = templateSummary(savedTemplate());
  const props = { editing: false, dirty: false, onOpen: () => {}, onDelete: () => {}, onCopyId: () => {} };
  const card = (cover: typeof template.cover, updatingCover = false) => <Tooltip.Provider><TemplateCard template={{ ...template, cover }} {...props} updatingCover={updatingCover} /></Tooltip.Provider>;
  const cover = { url: "https://images.test/cover.png", source: "builtin", revision: "new", publishedRevision: "old" };
  fetchMock.mockResolvedValueOnce(new Response("old")).mockResolvedValueOnce(new Response("new"));
  const view = render(card(cover, true));
  expect(view.getByText("封面更新中…")).toBeTruthy();
  expect(view.queryByText("封面更新失败")).toBeNull();
  view.rerender(card(cover));
  expect(view.getByText("封面更新失败")).toBeTruthy();
  expect(view.queryByRole("button", { name: "刷新封面" })).toBeNull();
  await act(async () => view.rerender(card({ ...cover, publishedRevision: "new" })));
  expect(view.queryByText("封面更新失败")).toBeNull();
  expect(view.queryByRole("button", { name: "刷新封面" })).toBeNull();
});

// 版本在数据库变化才重新读取同一个地址，来回渲染同一版本不会启动截图。
test("模板封面用固定地址读取新的 PNG", async () => {
  const summary = templateSummary(savedTemplate());
  const cover = { url: "https://images.test/one.png", source: "builtin", revision: "a", publishedRevision: "a" };
  fetchMock.mockResolvedValueOnce(new Response("red")).mockResolvedValueOnce(new Response("blue"));
  const card = render(<TemplateCover template={{ ...summary, cover }} />);
  await waitFor(() => expect(card.container.querySelector("img")).toBeTruthy());
  card.rerender(<TemplateCover template={{ ...summary, name: "新名字", cover }} />);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  card.rerender(<TemplateCover template={{ ...summary, cover: { ...cover, revision: "b", publishedRevision: "b" } }} />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  const urls = fetchMock.mock.calls.map(([url]) => String(url));
  expect(urls[0]).toBe(urls[1]);
  expect(urls[0]).toEndWith(`/template/${summary.template_id}/cover`);
});

// 两个入口同时挂载，随后只保留一个，最后切换到操练场。
test("删除确认、网格和操练场共用同一张封面，发布新版才再读取", async () => {
  const template = { ...templateSummary(savedTemplate()), template_id: "shared-cover",
    cover: { url: "https://images.test/shared.png", source: "builtin", revision: "a", publishedRevision: "a" } };
  let finish!: (response: Response) => void;
  fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  const dialog = render(<TemplateCover template={template} />);
  const grid = render(<TemplateCover template={template} />);
  dialog.unmount();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await act(async () => finish(new Response("image a")));
  expect(grid.container.querySelector("img")).toBeTruthy();
  grid.unmount();
  const compact = render(<TemplateCover template={template} compact />);
  await waitFor(() => expect(compact.container.querySelector("img")).toBeTruthy());
  expect(fetchMock).toHaveBeenCalledTimes(1);
  fetchMock.mockResolvedValueOnce(new Response("image b"));
  await act(async () => compact.rerender(<TemplateCover template={{ ...template, cover: { ...template.cover, revision: "b", publishedRevision: "b" } }} compact />));
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

// 读取出错只移除失败的请求，下一次进入可以重新读取同一版本。
test("封面读取失败后同版可以再次请求", async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response("png"));
  await expect(readTemplateCover("read-retry", "v1")).rejects.toThrow("503");
  expect(await (await readTemplateCover("read-retry", "v1")).text()).toBe("png");
});

// 第一次上传失败后，重试发送同一张内存图片，无需重新保存模板或再次截图。
test("上传失败重试只重传该版本的 PNG", async () => {
  const id = "retry-1";
  const blob = new Blob(["png"], { type: "image/png" });
  const captures: number[] = [];
  const capture = async () => { captures.push(1); return blob; };
  fetchMock.mockResolvedValueOnce(new Response("{}", { status: 503 }));
  await expect(publishCover(id, "a", capture)).rejects.toThrow();
  expect(hasCoverBlob(id, "a")).toBe(true);
  fetchMock.mockResolvedValueOnce(Response.json({ url: "https://images.test/retry.png", revision: "a" }));
  expect((await publishCover(id, "a", capture)).url).toEndWith(".png");
  expect(captures).toHaveLength(1);
  expect(hasCoverBlob(id, "a")).toBe(false);
  for (const [url, init] of fetchMock.mock.calls) {
    expect(String(url)).toEndWith("/template/retry-1/cover/a");
    expect(init?.method).toBe("PUT");
    expect(((init?.body as FormData).get("file") as File).type).toBe("image/png");
  }
});

// 已发布的图片要重截；网络重试沿用同一份 PNG 与刷新意图，成功后消费服务端的新版本。
test("手动刷新推进已发布封面的版本", async () => {
  const capture = mock(async () => new Blob(["new png"], { type: "image/png" }));
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(publishCover("manual", "a", capture, true)).rejects.toThrow();
  fetchMock.mockResolvedValueOnce(Response.json({ url: "same.png", revision: "b" }));
  expect(await publishCover("manual", "a", capture)).toEqual({ url: "same.png", revision: "b" });
  expect(capture).toHaveBeenCalledTimes(1);
  for (const [, init] of fetchMock.mock.calls) expect((init?.body as FormData).get("refresh")).toBe("true");
});
