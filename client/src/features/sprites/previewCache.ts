/** AI 资产降级封面：共享在途 HTML 请求，让浏览器按服务端缓存头重新验证，适配 srcdoc 并限制并发初始化。 */
import { updateFetch as fetch } from "@/lib/update-guard";

/** 同时下载并冷启动降级封面播放器的并发上限，避免同时解析多个 Remotion 包卡住主线程。 */
export const MAX_CONCURRENT_COVERS = 2;

/** 与服务端 `player_page` 等价的 CSP（sandbox 由 iframe 属性强制，meta 中不包含 sandbox 指令）。 */
const PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src http: https:; media-src http: https: data:; img-src http: https: data:; connect-src 'none'; base-uri 'none'; form-action 'none'";

/** 同一预览地址的卡片共享一次下载；最后一个等待者退出时终止网络请求及正文读取。 */
interface PreviewRequest {
  controller: AbortController;
  html: Promise<string>;
  readers: number;
}

const inFlight = new Map<string, PreviewRequest>();

/** 同一来源版本也能重建播放器。只合并在途请求，复用正文前由浏览器协商 ETag，旧后端的 no-store 同样生效。 */
function startPreview(url: string): PreviewRequest {
  const controller = new AbortController();
  const html = fetch(url, { signal: controller.signal, cache: "no-cache" }).then((response) => {
    if (!response.ok) throw new Error(`预览页读取失败（HTTP ${response.status}）`);
    return response.text();
  }).finally(() => {
    if (inFlight.get(url)?.controller === controller) inFlight.delete(url);
  });
  const request = { controller, html, readers: 0 };
  inFlight.set(url, request);
  return request;
}

/** 每个卡片独立取消等待；同地址仍有其他卡片时保留底层请求。 */
export function loadPreviewHtml(url: string, signal: AbortSignal): Promise<string> {
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  const request = inFlight.get(url) ?? startPreview(url);
  request.readers++;
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => {
      if (--request.readers === 0 && inFlight.get(url) === request) {
        inFlight.delete(url);
        request.controller.abort();
      }
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    request.html.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * 为 `iframe.srcdoc` 适配预览页 HTML：注入 CSP 与本次挂载的虚拟位置（含 `#channel`、`?sync=1&fonts=host` 与完整源地址），
 * 并仅在可执行 `<script>` 内将独立的 `location.(href|search|hash)` 改写为读取 `window.__IMV_LOC__`。
 */
export function preparePreviewSrcdoc(html: string, virtualUrl: string): string {
  const parsed = new URL(virtualUrl);
  const locationLiteral = JSON.stringify({
    href: parsed.href,
    search: parsed.search,
    hash: parsed.hash,
  }).replace(/</g, "\\u003c");
  const prelude = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><script>window.__IMV_LOC__=${locationLiteral};</script>`;
  const rewritten = html.replace(
    /(<script(?![^>]*\btype\s*=\s*["']application\/json["'])[^>]*>)([\s\S]*?)(<\/script>)/gi,
    (_match, open: string, body: string, close: string) =>
      `${open}${body.replace(/(?<![.\w$])(?:window\.)?location\.(href|search|hash)\b/g, "window.__IMV_LOC__.$1")}${close}`,
  );
  const htmlTag = /<html\b[^>]*>/i.exec(rewritten);
  if (htmlTag) {
    const at = htmlTag.index + htmlTag[0].length;
    return `${rewritten.slice(0, at)}${prelude}${rewritten.slice(at)}`;
  }
  const doctype = /<!doctype\b[^>]*>/i.exec(rewritten);
  if (doctype) {
    const at = doctype.index + doctype[0].length;
    return `${rewritten.slice(0, at)}${prelude}${rewritten.slice(at)}`;
  }
  return `${prelude}${rewritten}`;
}

interface Waiter {
  grant: (release: () => void) => void;
  cancel: () => void;
}

let activeCovers = 0;
const coverWaiters: Waiter[] = [];

/** 释放一个封面并发槽位并立即唤醒队首等待者；重复释放安全忽略。 */
function createRelease(): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeCovers = Math.max(0, activeCovers - 1);
    while (coverWaiters.length > 0 && activeCovers < MAX_CONCURRENT_COVERS) {
      const next = coverWaiters.shift()!;
      activeCovers += 1;
      next.grant(createRelease());
    }
  };
}

/**
 * 申请一个封面加载/初始化槽位，超额时按进入顺序排队；`signal` 取消时会立刻从队列移除，不占用后续卡片名额。
 * 调用方在封面就绪、失败或卸载时必须执行返回的释放函数。
 */
export function acquireCoverSlot(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  if (activeCovers < MAX_CONCURRENT_COVERS) {
    activeCovers += 1;
    return Promise.resolve(createRelease());
  }
  return new Promise<() => void>((resolve, reject) => {
    const waiter: Waiter = {
      grant: (release) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(release);
      },
      cancel: () => reject(new DOMException("Aborted", "AbortError")),
    };
    const onAbort = () => {
      const index = coverWaiters.indexOf(waiter);
      if (index !== -1) coverWaiters.splice(index, 1);
      waiter.cancel();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    coverWaiters.push(waiter);
  });
}

/** 终止在途预览并清空排队状态，仅用于测试隔离。 */
export function resetPreviewCache(): void {
  for (const request of inFlight.values()) request.controller.abort();
  inFlight.clear();
  activeCovers = 0;
  while (coverWaiters.length > 0) coverWaiters.shift()!.cancel();
}
