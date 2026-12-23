/**
 * AI 资产预览页的宿主缓存、srcdoc 适配与封面并发排队池（当服务端未提供 `/cover` 静态图或单张静态封面暂不可用时的自动降级路径）：
 * 1. 宿主页面以普通来源拉取预览 HTML，按服务地址、资产 ID 与来源版本缓存在内存 LRU（及不可变版本的 CacheStorage）中，
 *    避免 sandbox iframe 不透明来源与 `Cache-Control: no-store` 导致反复下载 500KB+ 预览包。
 * 2. 注入与服务端等价的 CSP 与虚拟 `window.__IMV_LOC__`，使 `srcdoc` 文档能兼容 `sync=1`、`fonts=host`、`#channel` 与字体相对路径。
 * 3. 通过有界并发池限制同时初始化的降级封面 iframe 数量，滚出视口的等待项立即取消，防止多播放器同时冷启动拖卡主线程。
 */
import { updateFetch as fetch } from "@/lib/update-guard";
import { apiBase } from "@/lib/api-base";

/** 内存 LRU 缓存上限，兼顾二次切换命中率与内存占用。 */
const MAX_MEMORY_ENTRIES = 60;
/** 持久化版本化预览 HTML 使用的 CacheStorage 名称。 */
const CACHE_STORAGE_NAME = "imv-sprite-preview-v1";
/** 同时下载并冷启动降级封面播放器的并发上限，避免同时解析多个 Remotion 包卡住主线程。 */
export const MAX_CONCURRENT_COVERS = 2;

/** 与服务端 `player_page` 等价的 CSP（sandbox 由 iframe 属性强制，meta 中不包含 sandbox 指令）。 */
const PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src http: https:; media-src http: https: data:; img-src http: https: data:; connect-src 'none'; base-uri 'none'; form-action 'none'";

/** 按访问顺序维护的内存缓存；越晚命中的条目越靠后。 */
const memoryCache = new Map<string, string>();
/** 同键并发请求去重，避免同一资产在首屏同时发出多次网络请求。 */
const inFlight = new Map<string, Promise<string>>();

/** 写入内存 LRU 缓存，超出上限时淘汰最久未使用的条目。 */
function remember(key: string, html: string): void {
  memoryCache.delete(key);
  memoryCache.set(key, html);
  while (memoryCache.size > MAX_MEMORY_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest === undefined) break;
    memoryCache.delete(oldest);
  }
}

/** 从内存缓存读取并刷新 LRU 顺序。 */
function recall(key: string): string | undefined {
  const hit = memoryCache.get(key);
  if (hit === undefined) return undefined;
  memoryCache.delete(key);
  memoryCache.set(key, hit);
  return hit;
}

/** 构造预览缓存键；包含当前服务地址，切换后端服务时自动隔离。 */
function previewCacheKey(spriteId: string, sourceVersionId?: string): string {
  return `${apiBase()}|${spriteId}|${sourceVersionId ?? ""}`;
}

/** 在支持 CacheStorage 的浏览器上下文里安全打开持久缓存；不可用时退回纯内存缓存。 */
async function openDiskCache(): Promise<Cache | null> {
  if (typeof caches === "undefined") return null;
  try {
    return await caches.open(CACHE_STORAGE_NAME);
  } catch {
    return null;
  }
}

/**
 * 读取预览页原始 HTML：优先内存缓存，其次版本化 CacheStorage，未命中时由宿主发起一次去重请求。
 * 取消信号只中断当前调用方等待，不破坏其他共享同一在途请求的调用方。
 */
export async function loadPreviewHtml(
  requestUrl: string,
  spriteId: string,
  sourceVersionId: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const key = previewCacheKey(spriteId, sourceVersionId);
  const cached = recall(key);
  if (cached !== undefined) return cached;

  let pending = inFlight.get(key);
  if (!pending) {
    pending = (async () => {
      const disk = sourceVersionId ? await openDiskCache() : null;
      if (disk) {
        try {
          const hit = await disk.match(requestUrl);
          if (hit) {
            const text = await hit.text();
            remember(key, text);
            return text;
          }
        } catch {
          // 持久缓存读取失败不影响继续走网络请求。
        }
      }
      const response = await fetch(requestUrl);
      if (!response.ok) throw new Error(`预览页读取失败（HTTP ${response.status}）`);
      const text = await response.text();
      remember(key, text);
      if (disk) {
        void disk.put(requestUrl, new Response(text, { headers: { "Content-Type": "text/html; charset=utf-8" } })).catch(() => {});
      }
      return text;
    })().finally(() => {
      if (inFlight.get(key) === pending) inFlight.delete(key);
    });
    inFlight.set(key, pending);
  }

  if (!signal) return pending;
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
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

/** 清空内存缓存与排队状态，仅用于测试隔离。 */
export function resetPreviewCache(): void {
  memoryCache.clear();
  inFlight.clear();
  activeCovers = 0;
  while (coverWaiters.length > 0) coverWaiters.shift()!.cancel();
}
