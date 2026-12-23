/**
 * AI 资产封面：默认优先使用服务端本地磁盘缓存的静态透明 WebP 缩略图（`GET /api/sprites/{id}/cover`，普通 `<img loading="lazy">`、零 iframe 开销）；
 * 当连接尚未升级 `/cover` 的旧后端或单张静态封面不可用时，自动降级为宿主请求 + 2 路并发排队的 `srcDoc` 同步预览，确保新旧服务端下都能正常显示效果。
 */
import { useEffect, useRef, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { apiBase } from "@/lib/api-base";
import { cn } from "@/lib/utils";
import { acquireCoverSlot, loadPreviewHtml, preparePreviewSrcdoc } from "@/features/sprites/previewCache";
import { HOST_FONTS, sendPreviewFonts } from "@/features/sprites/previewFonts";
import { SpriteKind } from "@/generated/imv/sprite/v1/sprite_pb";
import type { SpriteAsset } from "@/features/sprites/model";
import { CoverPlaceholder } from "./AssetBrowser";

/** 降级预览截取的位置占资产时长的比例：第一项是静止封面，其余在悬停或聚焦时依次轮播。 */
const COVER_POSITIONS = [0.5, 0.2, 0.8];
/** 悬停轮播的帧间隔。 */
const CYCLE_MS = 700;
/** 播放器收到定位后绘制新帧所需的等待，之后才显示，避免闪现第 0 帧。 */
const SHOW_DELAY_MS = 150;
/** 取得并发名额后，下载、读取正文和等待播放器就绪共用这一期限。 */
const READY_TIMEOUT_MS = 15_000;

type FallbackStatus = "loading" | "ready" | "unsupported" | "failed";

/** 用户要求减少动态效果时只显示静止封面，不轮播。 */
function reducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/**
 * 封面按版本键控挂载：覆盖资产（来源版本变化）重新请求封面并清除旧状态，单纯改名不重载。
 * 优先加载轻量静态 WebP `<img>`；仅在静态图返回失败时降级到 `srcDoc` 预览。
 */
export function SpriteCover({ asset, active = false }: { asset: SpriteAsset; active?: boolean }) {
  return <CoverSwitch key={`${asset.id}:${asset.sourceVersionId ?? ""}`} asset={asset} active={active} />;
}

/** 静态图优先容器：静态封面成功时全程零 iframe；静态封面不可用（例如旧后端 404）时无缝切到降级预览。 */
function CoverSwitch({ asset, active }: { asset: SpriteAsset; active: boolean }) {
  const [loaded, setLoaded] = useState(false);
  const [useFallback, setUseFallback] = useState(false);
  const coverUrl = `${apiBase()}/api/sprites/${encodeURIComponent(asset.id)}/cover${asset.sourceVersionId ? `?v=${encodeURIComponent(asset.sourceVersionId)}` : ""}`;

  if (useFallback) {
    return <FallbackPreviewCover asset={asset} active={active} />;
  }

  return (
    <div aria-hidden="true" className="relative flex size-full items-center justify-center overflow-hidden p-1.5">
      <img
        src={coverUrl}
        alt=""
        loading="lazy"
        decoding="async"
        onLoad={() => setLoaded(true)}
        onError={() => setUseFallback(true)}
        className={cn("size-full object-contain transition-opacity duration-150", loaded ? "opacity-100" : "opacity-0")}
      />
      {!loaded && <Skeleton className="absolute inset-0 rounded-none" />}
    </div>
  );
}

/** 静态封面不可用时的降级封面：使用宿主 HTML 请求、srcDoc 注入与 2 路并发排队，避免多卡同时冷启动卡顿。 */
function FallbackPreviewCover({ asset, active }: { asset: SpriteAsset; active: boolean }) {
  const [channel] = useState(() => crypto.randomUUID());
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [visible, setVisible] = useState(false);
  const [status, setStatus] = useState<FallbackStatus>("loading");
  const [srcdoc, setSrcdoc] = useState<string | null>(null);
  const [position, setPosition] = useState(0);
  const [shown, setShown] = useState(false);
  const crop = asset.kind === SpriteKind.TEXT && asset.box.width > 0 && asset.box.height > 0 ? asset.box : null;
  const aspect = crop ? crop.width / crop.height : asset.aspect;
  const requestUrl = `${apiBase()}/api/sprites/${encodeURIComponent(asset.id)}/preview?overlay=true&sync=1&${HOST_FONTS}${asset.sourceVersionId ? `&version=${encodeURIComponent(asset.sourceVersionId)}` : ""}`;
  const previewUrl = `${requestUrl}#${channel}`;

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") return setVisible(true);
    const observer = new IntersectionObserver(([entry]) => {
      setVisible(entry.isIntersecting);
      if (entry.isIntersecting) return;
      setSrcdoc(null);
      setStatus((value) => value === "ready" ? "loading" : value);
      setShown(false);
      setPosition(0);
    }, { rootMargin: "240px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible || status !== "loading") return;
    const controller = new AbortController();
    let release: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      try {
        release = await acquireCoverSlot(controller.signal);
        if (controller.signal.aborted) { release(); return; }
        // 排队不占用超时预算。进入 loading 后的每个阶段都受同一个定时器约束。
        timer = setTimeout(() => {
          controller.abort();
          setStatus("failed");
        }, READY_TIMEOUT_MS);
        const html = await loadPreviewHtml(requestUrl, controller.signal);
        if (!controller.signal.aborted) setSrcdoc(preparePreviewSrcdoc(html, previewUrl));
      } catch {
        if (!controller.signal.aborted) setStatus("failed");
      }
    })();
    // 就绪、失败、滚出视口或卸载时都释放名额，同时取消尚未完成的下载。
    return () => {
      clearTimeout(timer);
      controller.abort();
      release?.();
    };
  }, [visible, status, requestUrl, previewUrl]);

  useEffect(() => {
    if (!visible || !srcdoc) return;
    function receive(event: MessageEvent) {
      const target = frame.current?.contentWindow;
      if (!target || event.source !== target || event.data?.channel !== channel) return;
      if (event.data.type === "imv-preview-fonts-request") sendPreviewFonts(target, channel);
      else if (event.data.type === "imv-preview-ready") setStatus(event.data.sync === true ? "ready" : "unsupported");
      else if (event.data.type === "imv-preview-error") setStatus("failed");
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [visible, srcdoc, channel]);

  useEffect(() => {
    if (status !== "ready") return;
    frame.current?.contentWindow?.postMessage({ type: "imv-preview-sync", channel, time: Number((asset.seconds * COVER_POSITIONS[position]).toFixed(3)) }, "*");
  }, [status, position, asset.seconds, channel]);

  useEffect(() => {
    if (status !== "ready") return;
    const timer = setTimeout(() => setShown(true), SHOW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [status]);

  useEffect(() => {
    if (!active) return setPosition(0);
    if (status !== "ready" || reducedMotion()) return;
    const next = () => setPosition((value) => (value + 1) % COVER_POSITIONS.length);
    next();
    const timer = setInterval(next, CYCLE_MS);
    return () => clearInterval(timer);
  }, [active, status]);

  if (status === "unsupported" || status === "failed") {
    const reason = status === "failed" ? "封面加载失败" : "暂无封面";
    const name = asset.name || asset.id;
    return (
      <div ref={box} aria-hidden="true" className="flex size-full items-center justify-center">
        {asset.kind === SpriteKind.TEXT ? (
          <span
            title={`${name}（${reason}）`}
            className={cn("line-clamp-2 break-all px-1 text-[11px] leading-[13px] [@media(hover:none)]:pr-7", active && "pr-7")}
          >{name}</span>
        ) : <CoverPlaceholder text={reason} />}
      </div>
    );
  }

  return (
    <div ref={box} aria-hidden="true" className="relative shrink-0 overflow-hidden" style={{ width: crop ? `min(100cqw, ${aspect * 100}cqh)` : `${Math.min(1, aspect) * 100}%`, aspectRatio: aspect }}>
      {visible && srcdoc !== null && (
        <iframe
          ref={frame}
          title={`AI 资产封面：${asset.name}`}
          sandbox="allow-scripts"
          tabIndex={-1}
          srcDoc={srcdoc}
          data-preview-src={previewUrl}
          className="pointer-events-none absolute inset-0 h-full w-full border-0"
          style={{ colorScheme: "light", visibility: shown ? "visible" : "hidden",
            ...(crop && {
              width: `${asset.width / crop.width * 100}%`, height: `${asset.height / crop.height * 100}%`,
              left: `${-crop.x / crop.width * 100}%`, top: `${-crop.y / crop.height * 100}%`,
            }),
          }}
        />
      )}
      {!shown && <Skeleton className="absolute inset-0 rounded-none" />}
    </div>
  );
}
