/** AI 资产封面核心测试：静态图优先，旧后端降级预览的请求共享、取消、超时与并发排队；执行 bun run test。 */
import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SpriteCover } from "@/features/templates/SpriteCover";
import { SpriteCatalog } from "@/features/templates/SpritePanels";
import { loadPreviewHtml, MAX_CONCURRENT_COVERS, preparePreviewSrcdoc } from "@/features/sprites/previewCache";
import { updateBlockers } from "@/lib/update-guard";
import type { useSpriteCatalog } from "@/features/templates/useSpriteCatalog";
import { SpriteKind } from "@/generated/imv/sprite/v1/sprite_pb";
import type { SpriteAsset } from "@/features/sprites/model";
import { fetchMock } from "./setup";

const asset: SpriteAsset = {
  id: "s1", name: "霓虹标题", kind: SpriteKind.TEXT, seconds: 3, aspect: 9 / 16,
  width: 1080, height: 1920, fps: 30, box: { x: 0, y: 0, width: 1080, height: 1920 }, parameters: [],
};

const originalObserver = globalThis.IntersectionObserver;

beforeEach(() => {
  globalThis.IntersectionObserver = class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe() { this.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver); }
    disconnect() {}
    unobserve() {}
    takeRecords() { return []; }
  } as unknown as typeof IntersectionObserver;
});

afterEach(() => {
  globalThis.IntersectionObserver = originalObserver;
});

/** 模拟预览接口返回同步播放器 HTML。 */
function mockPreviewHtml() {
  fetchMock.mockImplementation((async (url) => {
    if (new URL(String(url)).pathname.endsWith("/preview")) {
      return new Response("<!doctype html><html><body><script>const ch = window.location.hash.slice(1);</script></body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    throw new Error(`未配置请求：${String(url)}`);
  }) as typeof fetch);
}

// 场景：新版服务端提供 `/cover` 时，列表封面只渲染普通懒加载 img、零 iframe，携带来源版本供强缓存；改名复用、覆盖切新版。
test("默认只渲染懒加载 img（零 iframe），改名不重载、覆盖切换版本", () => {
  const { container, rerender } = render(<SpriteCover asset={{ ...asset, sourceVersionId: "v1" }} active={false} />);
  expect(container.querySelector("iframe")).toBeNull();
  const img = container.querySelector("img")!;
  expect(img.getAttribute("loading")).toBe("lazy");
  expect(img.getAttribute("src")).toBe("http://api.test:8000/api/sprites/s1/cover?v=v1");
  expect(img.className).toContain("opacity-0");
  fireEvent.load(img);
  expect(img.className).toContain("opacity-100");
  rerender(<SpriteCover asset={{ ...asset, name: "改名", sourceVersionId: "v1" }} active={false} />);
  expect(container.querySelector("img")).toBe(img);
  rerender(<SpriteCover asset={{ ...asset, name: "改名", sourceVersionId: "v2" }} active={false} />);
  const next = container.querySelector("img")!;
  expect(next).not.toBe(img);
  expect(next.getAttribute("src")).toBe("http://api.test:8000/api/sprites/s1/cover?v=v2");
});

// 场景：连接尚未部署 `/cover` 的旧后端时，`img` 失败自动降级到 `srcDoc` 同步预览并正常定格显示。
test("静态封面 404 时自动降级到 srcDoc 同步预览", async () => {
  mockPreviewHtml();
  const { container } = render(<SpriteCover asset={{ ...asset, sourceVersionId: "v1" }} active={false} />);
  fireEvent.error(container.querySelector("img")!);
  const frame = await screen.findByTitle<HTMLIFrameElement>("AI 资产封面：霓虹标题");
  const previewSrc = frame.getAttribute("data-preview-src") ?? "";
  const channel = new URL(previewSrc).hash.slice(1);
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.getAttribute("srcdoc")).toContain("window.__IMV_LOC__=");
  const post = spyOn(frame.contentWindow!, "postMessage");
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { channel, type: "imv-preview-ready", sync: true } }));
  });
  expect(post).toHaveBeenCalledWith({ type: "imv-preview-sync", channel, time: 1.5 }, "*");
  await waitFor(() => expect(frame.style.visibility).toBe("visible"));
});

// 场景：降级路径同时进入多张封面时按 2 路并发排队，避免旧后端下首屏全部同时冷启动卡死主线程。
test("降级预览按并发上限排队启动", async () => {
  mockPreviewHtml();
  const items = [1, 2, 3, 4].map((index) => ({ ...asset, id: `s-${index}`, name: `字效-${index}` }));
  const { container } = render(<>{items.map((item) => <SpriteCover key={item.id} asset={item} active={false} />)}</>);
  for (const img of container.querySelectorAll("img")) fireEvent.error(img);
  const first = await screen.findByTitle<HTMLIFrameElement>("AI 资产封面：字效-1");
  await screen.findByTitle<HTMLIFrameElement>("AI 资产封面：字效-2");
  expect(screen.queryByTitle("AI 资产封面：字效-3")).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(MAX_CONCURRENT_COVERS);
  const channel = new URL(first.getAttribute("data-preview-src")!).hash.slice(1);
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", { source: first.contentWindow, data: { channel, type: "imv-preview-ready", sync: true } }));
  });
  await waitFor(() => expect(screen.queryByTitle("AI 资产封面：字效-3")).not.toBeNull());
});

// 回归：同一来源版本的播放器包也能修复，no-store 降级响应仅共享本次下载，不保留到下一次预览。
test("共享在途预览时允许单独取消，下一次读取同版本能看到修复结果", async () => {
  const url = "http://api.test:8000/api/sprites/s1/preview?version=v1";
  const pending = Promise.withResolvers<Response>();
  fetchMock.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(new Response("repaired"));
  const first = new AbortController();
  const second = new AbortController();
  const cancelled = loadPreviewHtml(url, first.signal);
  const remaining = loadPreviewHtml(url, second.signal);
  first.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
  pending.resolve(new Response("legacy", { headers: { "Cache-Control": "no-store" } }));
  expect(await remaining).toBe("legacy");
  expect(await loadPreviewHtml(url, second.signal)).toBe("repaired");
});

// 回归：请求头或正文挂起均会占用名额。超时后第三张卡片应启动，卸载时终止剩余请求并解除更新门禁。
test.each(["请求头", "正文"])("降级封面等待%s超时后释放并发名额", async (stage) => {
  const signals: AbortSignal[] = [];
  fetchMock.mockImplementation((async (_url, options) => {
    const signal = options!.signal!;
    signals.push(signal);
    const waiting = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
    if (stage === "请求头") return waiting;
    const response = new Response();
    response.text = () => waiting;
    return response;
  }) as typeof fetch);
  jest.useFakeTimers();
  try {
    const items = [1, 2, 3].map((n) => ({ ...asset, id: `s${n}`, name: `字效 ${n}` }));
    const view = render(<>{items.map((item) => <SpriteCover key={item.id} asset={item} />)}</>);
    await act(async () => { for (const img of view.container.querySelectorAll("img")) fireEvent.error(img); });
    expect(signals).toHaveLength(2);
    await act(async () => { jest.advanceTimersByTime(15_000); });
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true, false]);
    expect(screen.getByTitle("字效 1（封面加载失败）")).toBeTruthy();
    await act(async () => view.unmount());
    expect(signals[2].aborted).toBe(true);
    expect(updateBlockers()).toEqual([]);
  } finally {
    jest.useRealTimers();
  }
});

// 回归：静态封面与降级预览均失败时，字效卡片在封面按钮内回退显示可点击资产名，非字效显示占位提示。
test("静态图与降级预览均失败时优雅回退资产名和占位提示", async () => {
  fetchMock.mockResolvedValue(new Response("not found", { status: 404 }));
  const narrow = { ...asset, box: { x: 60, y: 840, width: 960, height: 240 } };
  const catalog = { assets: [narrow], error: "", refresh() {} } as unknown as ReturnType<typeof useSpriteCatalog>;
  const added: SpriteAsset[] = [];
  render(<SpriteCatalog catalog={catalog} placed={new Set()} onAdd={(item) => added.push(item)} />);
  const card = screen.getByRole("button", { name: "添加 AI 资产：霓虹标题" });
  expect(card.textContent).toBe("");
  fireEvent.error(card.querySelector("img")!);
  await waitFor(() => expect(card.textContent).toBe(narrow.name));
  expect(within(card).getByTitle(`${narrow.name}（封面加载失败）`)).toBeTruthy();
  fireEvent.click(within(card).getByText(narrow.name));
  expect(added).toEqual([narrow]);

  const filter = { ...asset, id: "f1", kind: SpriteKind.FILTER_OVERLAY };
  const view = render(<SpriteCover asset={filter} active={false} />);
  fireEvent.error(view.container.querySelector("img")!);
  await waitFor(() => expect(screen.getByText("封面加载失败")).toBeTruthy());
});

// 场景：srcdoc 改写只替换可执行脚本中的独立 location 引用，保留 JSON 数据与子框架 contentWindow.location.href。
test("preparePreviewSrcdoc 注入 CSP 与虚拟位置并安全改写脚本", () => {
  const raw = '<!doctype html><html><body><script type="application/json" id="imv-preview-host">{"text":"window.location.hash"}</script><script>const a=window.location.hash;const b=location.search;const c=t.contentWindow.location.href;</script></body></html>';
  const out = preparePreviewSrcdoc(raw, "http://api.test:8000/api/sprites/s1/preview?overlay=true&sync=1&fonts=host#chan-1");
  expect(out).toContain('http-equiv="Content-Security-Policy"');
  expect(out).toContain('"hash":"#chan-1"');
  expect(out).toContain('{"text":"window.location.hash"}');
  expect(out).toContain("const a=window.__IMV_LOC__.hash;const b=window.__IMV_LOC__.search;const c=t.contentWindow.location.href;");
});

// 场景：Remotion 目录按分类显示，分类内按名称搜索；点击把资产交给 onAdd。
test("Remotion 目录在分类内按名称搜索并添加", () => {
  const added: SpriteAsset[] = [];
  const other = { ...asset, id: "s2", name: "流光字幕" };
  const catalog = { assets: [asset, other], error: "", refresh() {} } as unknown as ReturnType<typeof useSpriteCatalog>;
  render(<SpriteCatalog catalog={catalog} placed={new Set()} onAdd={(item) => added.push(item)} />);
  const region = screen.getByRole("region", { name: "AI 资产" });
  expect(within(region).getAllByRole("radio").length).toBeGreaterThan(0);
  fireEvent.click(within(region).getByRole("radio", { name: "字幕字效" }));
  fireEvent.change(within(region).getByRole("searchbox", { name: "搜索 AI 资产" }), { target: { value: "流光" } });
  expect(within(region).queryByRole("button", { name: "添加 AI 资产：霓虹标题" })).toBeNull();
  fireEvent.click(within(region).getByRole("button", { name: "添加 AI 资产：流光字幕" }));
  expect(added).toEqual([other]);
  fireEvent.change(within(region).getByRole("searchbox", { name: "搜索 AI 资产" }), { target: { value: "不存在" } });
  expect(within(region).getByText("没有匹配的资产")).toBeTruthy();
});
