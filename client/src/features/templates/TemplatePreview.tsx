/**
 * SDK 预览组件：管理单个播放器、串行更新时间线；无效输入保留上次有效预览，IMS 渲染或载入时间线失败、卡住或 60 秒仍不能播放时降级为基础视频。
 * 播放位置由前端持有：IMS 就绪时由它推进，降级后由基础视频推进，二者都不可用时由前端时钟推进，换来源时接着当前位置与播放状态；
 * 播放按钮、进度条、时间轴、文字选择框与 AI 资产都只跟随这个位置，不等 IMS。卸载时清理订阅、异步任务和生成图片的 Blob URL。
 */
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { captureCoverFrame, captureFrame } from "./coverCapture";
import { frameMaskImage, frameMaskRects } from "./frameMask";
import { useFrameMaskImages } from "./useFrameMaskImages";
import { Maximize2, Minimize2, Pause, Play, RotateCw, SkipBack } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { inSplitScreen } from "./avatarPreview";
import { Hint } from "@/components/Hint";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { textKey, type Draft, type EffectAsset, type PreviewMedia } from "./model";
import { isTextTarget } from "./effects";
import { CAN_PLAY_TIMEOUT_MS, deferLicenseRequest, STALL_TIMEOUT_MS, loadSDK, readCatalog, waitForCanPlay, watchMattingModel, watchPlayer, watchSdkMedia, type CanPlayResult, type Player } from "./sdk";
import { BasicVideoPreview } from "./BasicVideoPreview";
import { PreviewClock, type PlaybackHandle } from "./previewClock";
import { buildTimeline, buildPreviewRows, mergeSpriteRows, PREVIEW_CANVAS, remotionTexts, type SpriteClip } from "./timeline";
import { centeredPlayerTimeline } from "./centeredTransitions";
import { PreviewTimeline, type BubbleTimingChange, type PreviewTimelineHandle } from "./PreviewTimeline";
import { SpriteOverlay, type SpriteOverlayHandle } from "./SpriteOverlay";
import type { ScreenPoint } from "./splitScreen";
import { PREVIEW_FPS, trackLabel, type ResolvedTimeline } from "./tracks";
import { MasterVideoInput } from "./MasterVideoInput";
import { debugLog, describe, diagnosticsEnabled, MEDIA_ERRORS, watchWindow } from "@/lib/diagnostics";
import { watchPlayback } from "./playbackStats";

/** 取帧只由独立预览调用，成功后返回裁好的封面 PNG。 */
export type CaptureCover = (stream?: MediaStream) => Promise<Blob>;

interface Props {
  /** 编辑器把轨道放在预览和参数下方，独立预览未指定挂载点时保持内联。 */
  timelineHost?: HTMLElement | null;
  captureRef?: Ref<CaptureCover>;
  /** 添加气泡时读取播放位置，不向工作区逐帧推送时间。 */
  playheadRef?: Ref<() => number>;
  onBubbleTiming?: BubbleTimingChange;
  draft: Draft;
  media?: PreviewMedia;
  resolved?: ResolvedTimeline;
  mediaError?: string;
  onRetryMedia?: () => void;
  onMediaChange?: (media: PreviewMedia) => void;
  videoInputKey?: string;
  onCatalog?: (catalog: EffectAsset[]) => void;
  selectedId?: string | null;
  selectionTargets?: ReadonlyMap<string, string>;
  onSelect?: (id: string) => void;
  videoOrder?: number[];
  /** 工作区保存的预览专用取景参数，与成片定位独立。 */
  avatarSource?: number;
  previewCenter?: ScreenPoint;
  sprites?: SpriteClip[];
  /** 在画面上拖动所选 AI 资产时回报新的内容中心坐标（画布像素）。 */
  onSpriteMove?: (id: string, x: number, y: number) => void;
}

/** 时间轴标记由三条片段和一条播放指针组成。 */
function TimelineMark() {
  return <span className="flex items-center justify-center" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" className="size-5"><rect x="2" y="7" width="8" height="4" rx="1" fill="currentColor" /><rect x="14" y="7" width="8" height="4" rx="1" fill="currentColor" /><rect x="5" y="15" width="13" height="4" rx="1" fill="currentColor" /><path d="M12 4v17m-2-18h4l-2 3-2-3Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /></svg></span>;
}

/** 底层时间线变化时重新应用并回到开头；独立气泡更新叠加层，无效输入保留预览。 */
export function TemplatePreview({ timelineHost, captureRef, playheadRef, onBubbleTiming, draft: editingDraft, media, resolved, mediaError, onRetryMedia, onMediaChange, videoInputKey, onCatalog, selectedId, selectionTargets, onSelect, sprites = [], onSpriteMove, videoOrder = defaultVideoOrder, avatarSource = 0, previewCenter = defaultPreviewCenter }: Props) {
  // 双语片段在验证草稿和应用 SDK 时间线时都替换中英文字，保留数字人预览的取景坐标。
  const bilingualClips = useMemo(() => new Set(sprites.filter((clip) => clip.bilingual).map((clip) => clip.id)), [sprites]);
  // 沿用时间轴构建的校验结果；有效草稿只缓存给预览，父组件保存的仍是当前编辑值。
  const [catalog, setCatalog] = useState<EffectAsset[]>(readCatalog);
  const latestCatalog = useRef(catalog);
  const lastValid = useRef({ media, draft: editingDraft, rows: [] as ReturnType<typeof buildPreviewRows>, notices: [] as string[] });
  const { draft, rows, notices, previewError } = useMemo(() => {
    const empty = { media, draft: editingDraft, rows: [] as ReturnType<typeof buildPreviewRows>, notices: [] as string[] };
    if (!media || !resolved) return { ...empty, previewError: "" };
    try {
      const timeline = buildTimeline(editingDraft, catalog, media, resolved, videoOrder, avatarSource, previewCenter, bilingualClips);
      lastValid.current = { media, draft: editingDraft, rows: buildPreviewRows(timeline), notices: timeline.notices };
      return { ...lastValid.current, previewError: "" };
    } catch (error) {
      return { ...(lastValid.current.media === media ? lastValid.current : empty), previewError: `预览参数无效：${error instanceof Error ? error.message : "请检查输入"}。修正后自动更新预览。` };
    }
  }, [editingDraft, catalog, media, resolved, videoOrder, avatarSource, previewCenter, bilingualClips]);
  const latestPreviewError = useRef(previewError);
  latestPreviewError.current = previewError;
  const latestCenter = useRef(previewCenter);
  latestCenter.current = previewCenter;
  const latestAvatar = useRef(avatarSource);
  latestAvatar.current = avatarSource;
  const duration = resolved?.duration ?? 0;
  const mattingPreview = draft.split_screen?.enabled && draft.split_screen.layout !== "circle" && draft.avatar_effects?.removeBackground;
  // 改由 Remotion 字效显示的文字变化时，SDK 需要重新应用时间线以隐藏或恢复 IMS 文字；双语字效还替换英文文字。
  const boundTexts = remotionTexts(draft, bilingualClips);
  const replacedTexts = [...boundTexts].sort().join();
  // 独立气泡由叠加层逐帧绘制。仅修改气泡不重载底层时间线，也不把正在编辑的画面跳回零秒。
  const playbackKey = useMemo(() => JSON.stringify([
    resolved?.duration, resolved?.clips, draft.tracks, draft.clips.filter((clip) => clip.fixed_text === undefined),
  ]), [resolved, draft]);
  const stage = useRef<HTMLDivElement>(null);
  const interactive = Boolean(onMediaChange);
  const [fullscreen, setFullscreen] = useState(false);
  const fullscreenRequest = useRef<{ exit: boolean } | null>(null);
  const fullscreenLabel = fullscreen ? "退出全屏" : "全屏预览";
  const FullscreenIcon = fullscreen ? Minimize2 : Maximize2;

  // 以实际全屏元素为准，浏览器或桌面端自行退出时也能还原按钮。
  useEffect(() => {
    const canvas = stage.current;
    if (!canvas || !interactive) return;
    const sync = () => setFullscreen(document.fullscreenElement === canvas);
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("keydown", escapeFullscreen);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("keydown", escapeFullscreen);
    };
  }, [interactive]);

  /** 主文档和 SDK 文档共用 Esc，浏览器原生退出后不再触发切换。 */
  function escapeFullscreen(event: KeyboardEvent) {
    if (event.key === "Escape" && (fullscreenRequest.current || document.fullscreenElement === stage.current)) void toggleFullscreen();
  }

  /** 保留文字选择、资产拖动和 SDK 控件的操作。iframe 元素属于另一个窗口，不能用本窗口的 instanceof 判断。 */
  function doubleClickVideo(event: Pick<MouseEvent, "target" | "defaultPrevented">) {
    const target = event.target as Element | null;
    if (event.defaultPrevented || target?.closest?.('button, input, select, textarea, a, [role="button"], [role="slider"], [contenteditable="true"]')) return;
    void toggleFullscreen();
  }

  /** 进入全屏是异步的。期间再次切换或按 Esc 只登记退出意图，待原请求完成后兑现。 */
  async function toggleFullscreen() {
    const canvas = stage.current;
    if (!canvas) return;
    if (fullscreenRequest.current) {
      fullscreenRequest.current.exit = true;
      return;
    }
    const request = { exit: document.fullscreenElement === canvas };
    fullscreenRequest.current = request;
    try {
      if (!request.exit) await canvas.requestFullscreen();
      if (request.exit && document.fullscreenElement === canvas) await document.exitFullscreen();
    } catch {
      toast.error("无法切换全屏预览");
    } finally {
      fullscreenRequest.current = null;
    }
  }
  const container = useRef<HTMLDivElement>(null);
  const latest = useRef(draft);
  const latestMedia = useRef(media);
  const latestOrder = useRef(videoOrder);
  const latestResolved = useRef(resolved);
  const latestTexts = useRef(replacedTexts);
  const latestBilingual = useRef(bilingualClips);
  const apply = useRef<(() => void) | null>(null);
  const catalogCallback = useRef(onCatalog);
  // IMS 播放器的播放入口，播放器就绪后才使用。
  const ims = useRef<PlaybackHandle | null>(null);
  const track = useRef<PreviewTimelineHandle>(null);
  const overlay = useRef<SpriteOverlayHandle>(null);
  const basic = useRef<PlaybackHandle>(null);
  // 前端持有的准确播放位置（秒），由当前画面来源回报；换来源时新来源从这里接着走。
  const clockTime = useRef(0);
  useImperativeHandle(playheadRef, () => () => clockTime.current, []);
  // 仅 SDK 的定位回执或实际绘制可确认帧号。每次变化替换对象，用于发现截图期间离开又返回。
  const confirmedFrame = useRef<{ frame: number } | null>(null);
  // 最近一次显示到界面的时间（0.1 秒为单位）。
  const shownDecisecond = useRef(0);
  const timelineRows = useMemo(() => mergeSpriteRows(rows, sprites).map((row) => ({ ...row,
    actions: row.actions.map((clip) => ({ ...clip, targetId: clip.targetId ? selectionTargets?.get(clip.targetId) ?? clip.targetId : undefined })),
  })), [rows, sprites, selectionTargets]);
  const [attempt, setAttempt] = useState(0);
  const maskImages = useFrameMaskImages(draft.frame_mask, PREVIEW_CANVAS.height, attempt);
  const latestMaskImages = useRef(maskImages.images);
  latestMaskImages.current = maskImages.images;
  const previousMaskReady = useRef(maskImages.ready);
  const [status, setStatus] = useState("正在加载预览组件…");
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [basicFallback, setBasicFallback] = useState(false);
  const [fallbackMask, setFallbackMask] = useState<string>();
  const maskPaintedAt = useRef(0);
  const showFallbackMask = basicFallback && frameMaskRects(draft.frame_mask, PREVIEW_CANVAS.height).length > 0;
  // 按上次绘制时间节流，持续拖动也每 250ms 使用最新配置；关闭、移除或退出降级时取消待绘制任务。
  useEffect(() => {
    if (!showFallbackMask || !maskImages.ready) { setFallbackMask(undefined); return; }
    const timer = setTimeout(() => {
      maskPaintedAt.current = performance.now();
      setFallbackMask(frameMaskImage(draft.frame_mask, PREVIEW_CANVAS.width, PREVIEW_CANVAS.height, maskImages.images));
    }, Math.max(0, 250 - (performance.now() - maskPaintedAt.current)));
    return () => clearTimeout(timer);
  }, [showFallbackMask, draft.frame_mask, maskImages.images, maskImages.ready]);
  const [basicReady, setBasicReady] = useState(false);
  // 切换基础视频的原因，显示在预览下方说明里。
  const [fallbackReason, setFallbackReason] = useState("");
  // 播放器内部加载失败的预览视频：元数据读取成功不代表 SDK 能播放（编码、跨域等），失败时不能只显示“已就绪”。
  const [mediaFailures, setMediaFailures] = useState<string[]>([]);
  const [seeking, setSeeking] = useState(false);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  // 播放意图包含等待 SDK 定位确认的阶段，画面来源切换时不能丢失。
  const playingNow = useRef(false);
  // 有画面在播放：IMS 预览就绪，或已降级且基础视频可以播放。
  const videoReady = ready || (basicFallback && basicReady);
  // 播放按钮、进度条、时间轴与文字选择框只需要解析出的时间：前端时钟随时可用，不等 IMS 或基础视频。
  const controlsReady = duration > 0;
  // 当前推进播放位置的画面来源：IMS 就绪时用它，降级后用基础视频，二者都不可用时用前端时钟。
  const source = ready ? "ims" : basicFallback && basicReady ? "basic" : "clock";
  // PreviewClock 只创建一次；用 ref 让它的回调判断当前是否仍由前端时钟驱动，避免来源交接时覆盖新状态。
  const sourceRef = useRef<"ims" | "basic" | "clock">("clock");
  sourceRef.current = source;
  // 图片未就绪时只从 SDK 画面略去上下蒙版，保留草稿和编辑轨道。图片到达后按实际蒙版重新应用。
  latest.current = maskImages.ready ? draft : { ...draft, frame_mask: undefined };
  latestMedia.current = media;
  latestOrder.current = videoOrder;
  latestResolved.current = resolved;
  latestTexts.current = replacedTexts;
  latestBilingual.current = bilingualClips;
  latestCatalog.current = catalog;
  catalogCallback.current = onCatalog;

  /** 记录播放状态并刷新播放按钮。 */
  const changePlaying = (value: boolean) => {
    playingNow.current = value;
    setPlaying(value);
  };

  /**
   * 画面来源回报的全局时间：AI 资产逐帧跟随；界面时间和时间轴游标最多每 0.1 秒更新一次
   * （时间轴组件每次移动游标都会整体重渲染，与 SDK 共用主线程，两处更新合并为一次渲染）。只读写 ref 与状态，可在旧闭包里调用。
   */
  const showTime = (value: number) => {
    const next = Math.max(0, Math.min(latestResolved.current?.duration ?? 0, value));
    clockTime.current = next;
    overlay.current?.setTime(next);
    const decisecond = Math.round(next * 10);
    if (decisecond === shownDecisecond.current) return;
    shownDecisecond.current = decisecond;
    setTime(decisecond / 10);
    track.current?.setTime(next);
  };

  const [clock] = useState(() => new PreviewClock({
    duration: () => latestResolved.current?.duration ?? 0,
    onTime: (value) => showTime(value),
    onPlayingChange: (value) => {
      changePlaying(value);
      if (sourceRef.current === "clock") setStatus(value ? "正在播放预览…" : "预览已暂停");
    },
    onEnd: () => {
      changePlaying(false);
      if (sourceRef.current === "clock") setStatus("预览结束，点击播放可重播");
    },
  }));
  /** 当前画面来源的播放入口。 */
  const activePlayback = (): PlaybackHandle => (source === "ims" ? ims.current : source === "basic" ? basic.current : null) ?? clock;

  useEffect(() => {
    let disposed = false;
    let active = false;
    let revision = 0;
    let instance: Player | null = null;
    let frame: HTMLIFrameElement | undefined;
    const controller = new AbortController();
    const transitionFrames = new Map<string, string>();
    const previewImages = new Map<string, string>();
    let appliedLayout: Draft["split_screen"];
    let previewMasks = new Map<string, { url: string; maskUrl: string }>();
    let appliedAvatar: number | undefined;
    let appliedCenter: typeof previewCenter | undefined;
    let appliedEffects: Draft["avatar_effects"];
    let appliedTracks: Draft["tracks"] | undefined;
    let appliedMask: Draft["frame_mask"];
    let appliedMedia: PreviewMedia | undefined;
    let appliedOrder: number[] | undefined;
    let appliedTexts: string | undefined;
    let appliedResolved: typeof resolved;
    let subscription: { unsubscribe(): void } | undefined;
    let stopPlayerLog: (() => void) | undefined;
    let stopPlayback: (() => void) | undefined;
    let stopLicenseWatch: (() => void) | undefined;
    let stopMattingWatch: (() => void) | undefined;
    // 模型属于当前 iframe，刷新或降级重试后必须重新确认。
    let mattingReady = false;
    let redrawMatting = false;
    let canPlayController: AbortController | undefined;
    let basicRequested = false;
    let mediaFailed = false;
    let notifyMediaCreated: ((media: HTMLMediaElement) => void) | undefined;
    let seekTarget: number | null = null;
    /** 独立于输入游标记录 SDK 确认的帧，同一帧的重复绘制可继续使用。 */
    const observeFrame = (seconds: number) => {
      const frame = Math.round(seconds * PREVIEW_FPS);
      if (frame !== confirmedFrame.current?.frame) confirmedFrame.current = { frame };
    };
    let resumeAfterSeek = false;
    let seekFrame: number | undefined;
    let seekTimer: ReturnType<typeof setTimeout> | undefined;
    let applyTimer: ReturnType<typeof setTimeout> | undefined;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let playTimer: ReturnType<typeof setTimeout> | undefined;
    setReady(false);
    setFailed(false);
    setBasicFallback(false);
    setBasicReady(false);
    basicRequested = false;
    setMediaFailures([]);
    setStatus("正在加载预览组件…");
    if (!media) { setStatus("正在读取预览视频…"); return; }

    /** 取消尚未完成的定位与播放，暂停、更新和卸载共用此清理入口。 */
    const cancel = () => {
      seekTarget = null;
      resumeAfterSeek = false;
      clearTimeout(playTimer);
      clearTimeout(seekTimer);
      clearTimeout(stallTimer);
      canPlayController?.abort();
      canPlayController = undefined;
      redrawMatting = false;
      if (seekFrame !== undefined) cancelAnimationFrame(seekFrame);
      seekFrame = undefined;
      if (!disposed) setSeeking(false);
    };

    /**
     * SDK 渲染引擎不可用、出错或卡住时切换到基础视频，只停用 IMS 文字与特效，不阻断普通视频播放。
     * reason 显示在预览下方并写进调试日志，error 只写进日志（带调用栈）。
     */
    const switchToBasicVideo = (reason: string, error?: unknown) => {
      if (disposed || mediaFailed || basicRequested) return;
      basicRequested = true;
      cancel();
      instance?.pause();
      setBasicFallback(true);
      setFallbackReason(reason);
      setReady(false);
      setFailed(false);
      setStatus("正在加载基础视频…");
      debugLog("模板预览", `切换基础视频预览：${reason}${error === undefined ? "" : `（${describe(error)}）`}`, "警告");
    };

    /** 定位超过等待时间时 SDK 已不能正常播放，切换基础视频，用户可重试 IMS 预览。 */
    const watchSeek = () => {
      setSeeking(true);
      clearTimeout(seekTimer);
      seekTimer = setTimeout(() => {
        debugLog("模板预览", `定位超时：10 秒内播放器没有确认定位到 ${seekTarget} 秒（当前 ${instance?.currentTime} 秒）`);
        switchToBasicVideo("10 秒内没有定位到播放位置");
      }, 10_000);
    };

    /**
     * IMS 播放中定时核对 SDK 时间：一段时间里没有前进说明 SDK 报告在播放却已卡住（例如系统 WebKitGTK 对 blob 视频一直等不到
     * canplaythrough），切换基础视频；前进了就从新位置接着核对。暂停、定位、修改与结束都会取消核对。
     */
    const watchStall = () => {
      clearTimeout(stallTimer);
      const from = instance?.currentTime;
      stallTimer = setTimeout(() => {
        if (!instance || disposed || basicRequested) return;
        // 停在结尾附近是播放结束，不算卡住。
        if (instance.currentTime >= (latestResolved.current?.duration ?? 0) - 0.1) return;
        if (instance.currentTime !== from) watchStall();
        else {
          debugLog("模板预览", `播放卡住：${STALL_TIMEOUT_MS / 1000} 秒内播放器时间停在 ${from} 秒`);
          switchToBasicVideo(`播放 ${STALL_TIMEOUT_MS / 1000} 秒没有前进`);
        }
      }, STALL_TIMEOUT_MS);
    };

    /** SDK 确认定位完成后才恢复播放，完成通知与画面更新分别处理。 */
    const finishSeek = () => {
      seekTarget = null;
      setSeeking(false);
      clearTimeout(seekTimer);
      if (resumeAfterSeek) {
        resumeAfterSeek = false;
        playTimer = setTimeout(() => {
          if (!disposed) {
            instance?.play();
            changePlaying(true);
            setStatus("正在播放预览…");
            watchStall();
          }
        }, 0);
      } else setStatus("预览已暂停");
    };

    // 避免异步旧时间线覆盖新配置；卸载后不再更新 React 状态。
    const update = async () => {
      if (!instance || active || disposed || basicRequested || latestPreviewError.current) return;
      active = true;
      setReady(false);
      if (!mediaFailed) setFailed(false);
      let applied = revision;
      let canPlay = Promise.resolve<CanPlayResult>("cancelled");
      const imageIds = new Set<string>();
      try {
        do {
          applied = revision;
          cancel();
          const currentDraft = latest.current;
          const currentMedia = latestMedia.current;
          const currentOrder = latestOrder.current;
          const currentTexts = latestTexts.current;
          const currentBilingual = latestBilingual.current;
          const currentResolved = latestResolved.current;
          if (!currentMedia || !currentResolved) { instance.pause(); return; }
          const applyStarted = performance.now();
          const currentCenter = latestCenter.current;
          const timeline = buildTimeline(currentDraft, latestCatalog.current, currentMedia, currentResolved, currentOrder, latestAvatar.current, currentCenter, currentBilingual);
          if (disposed) return;
          if (stage.current) stage.current.dataset.coverTextLayers = String(timeline.SubtitleTracks
            .flatMap(row => row.SubtitleTrackClips).filter(clip => clip.TimelineIn <= 1 && clip.TimelineOut > 1).length);
          instance.pause();
          instance.aspectRatio = timeline.AspectRatio;
          setStatus("正在应用效果并加载媒体…");
          // 清空 SDK 缓存的旧时间线，确保文字更新后只显示当前内容。
          instance.timeline = {};
          // 生成转场画面与 SDK 载入时间线同样设上限：卡在这里时 canplay 的计时还没开始，不能一直停在加载中。
          clearTimeout(applyTimer);
          applyTimer = setTimeout(() => switchToBasicVideo(`${CAN_PLAY_TIMEOUT_MS / 1000} 秒内没有载入时间线`), CAN_PLAY_TIMEOUT_MS);
          const playback = await centeredPlayerTimeline(timeline, controller.signal, transitionFrames, latestMaskImages.current);
          previewMasks = new Map();
          imageIds.clear();
          for (const row of playback.VideoTracks) for (const clip of row.VideoTrackClips) {
            if (!("MediaURL" in clip) || typeof clip.MediaURL !== "string") continue;
            if (clip.MediaURL.startsWith("data:image/")) imageIds.add(clip.MediaURL);
            if (!("MaskVideoURL" in clip) || typeof clip.MaskVideoURL !== "string") continue;
            // SDK 缓存媒体回调：把几何放进本次素材 ID，修改圆角或角色后才能重新读取蒙版。
            const id = `${clip.MediaURL}#imv-mask=${encodeURIComponent(clip.MaskVideoURL)}`;
            previewMasks.set(id, { url: clip.MediaURL, maskUrl: clip.MaskVideoURL });
            clip.MediaURL = id;
            delete clip.MaskVideoURL;
          }
          if (disposed || basicRequested) return;
          const framesReady = performance.now();
          canPlayController = new AbortController();
          const needsMatting = timeline.VideoTracks.some(row => row.VideoTrackClips.some(clip => clip.Effects.some(effect => effect.Type === "AI_RealMatting")));
          const timelineApplied = instance.setTimeline(playback);
          canPlay = waitForCanPlay(instance, timelineApplied, canPlayController.signal, () => {
            if (!needsMatting || mattingReady) return true;
            redrawMatting = true;
            return false;
          });
          await timelineApplied;
          clearTimeout(applyTimer);
          if (basicRequested) return;
          // 调试模式下记录明显变慢的修改：改参数后预览迟迟不更新时，区分转场画面生成与播放器载入时间线。
          const applyFinished = performance.now();
          if (diagnosticsEnabled() && applyFinished - applyStarted > 1500)
            debugLog("模板预览", `应用时间线用时 ${((applyFinished - applyStarted) / 1000).toFixed(1)} 秒（生成时间线与转场画面 ${((framesReady - applyStarted) / 1000).toFixed(1)} 秒，播放器载入 ${((applyFinished - framesReady) / 1000).toFixed(1)} 秒）`, "警告");
          if (!disposed && applied === revision) {
            appliedLayout = currentDraft.split_screen;
            appliedAvatar = latestAvatar.current;
            appliedCenter = currentCenter;
            appliedEffects = currentDraft.avatar_effects;
            appliedTracks = currentDraft.tracks;
            appliedMask = currentDraft.frame_mask;
            appliedMedia = currentMedia;
            appliedOrder = currentOrder;
            appliedTexts = currentTexts;
            appliedResolved = currentResolved;
          }
        } while (!disposed && applied !== revision);
        if (!disposed) {
          // 编辑已将前端时间归零。仅补齐蒙版时保留当前位置，等 canplay 后再由播放来源交接定位。
          if (clockTime.current === 0) instance.currentTime = 0;
          // 只有 canplay 才证明播放节点已建好；超时或取消都不能把预览标为可播放。
          const readiness = await canPlay;
          if (!disposed && !basicRequested && applied === revision && readiness === "canplay" && !mediaFailed) {
            // 新时间线可播放后再释放弃用图片，加载期间保留旧地址，仍被引用的图片继续复用。
            for (const [id, url] of previewImages) {
              if (imageIds.has(id)) continue;
              URL.revokeObjectURL(url);
              previewImages.delete(id);
            }
            setReady(true);
            setStatus("预览已就绪，点击播放查看效果");
          } else if (!disposed && !basicRequested && applied === revision && readiness === "timeout" && !mediaFailed) {
            switchToBasicVideo(`${CAN_PLAY_TIMEOUT_MS / 1000} 秒内没有可以播放的画面`);
          }
        }
      } catch (error) {
        // 生成转场画面或载入时间线失败同样只停用 IMS 部分；素材本身无法播放时保留上面的逐个视频提示。
        if (!disposed && !basicRequested) switchToBasicVideo(`应用时间线失败：${error instanceof Error ? error.message : "未知错误"}`, error);
      } finally {
        clearTimeout(applyTimer);
        active = false;
        canPlayController = undefined;
        if (!disposed && applied !== revision) void update();
      }
    };
    apply.current = () => {
      if (basicRequested || latestPreviewError.current) return;
      // 初始化已应用相同输入时，延迟通知无需再次重置播放位置。
      if (appliedEffects === latest.current.avatar_effects && appliedCenter === latestCenter.current && appliedLayout === latest.current.split_screen && appliedAvatar === latestAvatar.current && appliedTracks === latest.current.tracks && appliedMask === latest.current.frame_mask && appliedMedia === latestMedia.current && appliedOrder === latestOrder.current && appliedTexts === latestTexts.current && appliedResolved === latestResolved.current) return;
      revision++;
      canPlayController?.abort();
      void update();
    };
    // 工作区已读取真实媒体信息，每种尺寸使用独立 SDK 文档。画布尺寸固定，不等 IMS 加载（见 PREVIEW_CANVAS）。
    void Promise.resolve(media)
      .then(async (sources) => {
        if (disposed || !container.current) return;
        frame = document.createElement("iframe");
        frame.title = "模板预览播放器";
        frame.allow = "autoplay";
        frame.style.cssText = "display:block;width:100%;height:100%;border:0";
        // 使用应用自身 URL，让 SDK 能读取实际主机并完成 localhost 授权检查。
        const previewFrame = frame;
        await new Promise<void>((resolve, reject) => {
          const finish = (error?: Error) => {
            clearTimeout(timeout);
            previewFrame.onload = previewFrame.onerror = null;
            controller.signal.removeEventListener("abort", aborted);
            if (error) reject(error); else resolve();
          };
          const aborted = () => finish(new DOMException("预览页面加载已取消", "AbortError"));
          const timeout = setTimeout(() => finish(new Error("预览页面加载超时，请重试")), 10_000);
          previewFrame.onload = () => finish();
          previewFrame.onerror = () => finish(new Error("预览页面加载失败，请重试"));
          controller.signal.addEventListener("abort", aborted, { once: true });
          previewFrame.src = new URL("/template-preview.html", window.location.href).href;
          container.current!.append(previewFrame);
        });
        if (disposed) return;
        // SDK 在 iframe 里运行，它的报错与 console 不会冒泡到主窗口，需要单独监听。
        watchWindow(frame.contentWindow!, "模板预览 SDK");
        const target = frame.contentDocument!;
        // 同源 iframe 的事件不会冒泡到画面框。只监听双击和 Esc，播放器释放时一并取消。
        if (interactive) {
          target.addEventListener("dblclick", doubleClickVideo, { signal: controller.signal });
          target.addEventListener("keydown", escapeFullscreen, { signal: controller.signal });
        }
        // 渲染引擎等授权回应才初始化、请求失败后一直黑屏；须在 SDK 加载前把授权改为后台请求，授权结果不再决定是否降级。
        stopLicenseWatch = deferLicenseRequest(frame.contentWindow!);
        stopMattingWatch = watchMattingModel(frame.contentWindow!, (error) => {
          const current = latest.current;
          if (current.split_screen?.enabled && current.split_screen.layout !== "circle" && current.avatar_effects?.removeBackground)
            switchToBasicVideo("SDK 抠像加载或渲染失败", error);
        }, () => {
          mattingReady = true;
          // 已暂停时模型完成不会触发 SDK 重绘。只补一次当前帧，等新的 canplay 再交接播放位置。
          if (redrawMatting && instance && canPlayController && !canPlayController.signal.aborted)
            instance.currentTime = clockTime.current;
        });
        // SDK 的媒体元素不挂到文档上，加载失败由此记录并按视频序号提示（SDK 会在地址后追加 #t= 片段）。
        const sdkMedia = watchSdkMedia(target, (element) => {
          if (disposed || basicRequested) return;
          const url = (element.currentSrc || element.src).replace(/#.*$/, "");
          if ([...previewMasks.values()].some((mask) => mask.maskUrl === url)) {
            switchToBasicVideo("预览蒙版资源加载失败");
            return;
          }
          mediaFailed = true;
          // 停下 SDK，由前端时钟接着推进播放位置。
          cancel();
          instance?.pause();
          setReady(false);
          setFailed(true);
          const index = sources.findIndex((item) => item.url === url);
          const reason = MEDIA_ERRORS[element.error?.code ?? 0] ?? "未知错误";
          const message = `${index >= 0 ? `视频 ${index + 1} ` : "预览素材"}无法在播放器中播放（${reason}），请检查视频编码与跨域访问配置后重试预览。`;
          setStatus("预览素材无法播放，请检查视频编码与跨域访问配置后重试预览。");
          setMediaFailures((items) => items.includes(message) ? items : [...items, message]);
        }, (element) => notifyMediaCreated?.(element));
        target.documentElement.style.height = "100%";
        target.body.style.cssText = "margin:0;height:100%;overflow:hidden";
        const surface = target.createElement("div");
        surface.style.cssText = "width:100%;height:100%";
        target.body.append(surface);
        const sdk = await loadSDK(target, controller.signal);
        if (disposed || basicRequested) return;
        instance = new sdk({
          container: surface,
          mode: "component",
          controls: true,
          locale: "zh-CN",
          licenseConfig: { rootDomain: "", licenseKey: "" },
          aspectRatio: `${PREVIEW_CANVAS.width}:${PREVIEW_CANVAS.height}`,
          // SDK 按 16:9 的包围区域计算场景尺寸；竖屏画布受高度限制，按高度给出即得到 1080×1920。
          maxCanvasConfig: { height: PREVIEW_CANVAS.height },
          // 动态媒体回调必须同时返回蒙版；5.2.2 在此路径不会读取片段上的 MaskVideoURL。
          getMediaInfo: async (id, _type, _origin, url) => {
            const source = url || id;
            return previewMasks.get(source) ?? source;
          },
          getTimelineMaterials: async (materials) =>
            materials.map((item) => {
              if (typeof item.mediaId === "string" && item.mediaId.startsWith("data:image/")) {
                // 上游画布生成的 PNG/JPEG 都是 base64；WebKit 的 SDK 图片路径需同源 Blob URL，原素材 ID 保持不变。
                let src = previewImages.get(item.mediaId);
                if (!src) {
                  const comma = item.mediaId.indexOf(",");
                  const type = item.mediaId.slice(5, item.mediaId.indexOf(";"));
                  const bytes = Uint8Array.from(atob(item.mediaId.slice(comma + 1)), (char) => char.charCodeAt(0));
                  src = URL.createObjectURL(new Blob([bytes], { type }));
                  previewImages.set(item.mediaId, src);
                }
                return { ...item, image: { src } };
              }
              const sourceUrl = previewMasks.get(String(item.mediaId))?.url ?? item.mediaId;
              const video = sources.find((source) => source.url === sourceUrl);
              if (!video) throw new Error("预览素材缺少真实媒体信息");
              return { ...item, video: { duration: video.duration, width: video.width, height: video.height } };
            }),
        });
        // SDK 在初始化 Promise 中应用场景尺寸，等待该过程后设置 Timeline。
        await Promise.resolve();
        if (disposed) return;
        const sdkCatalog = readCatalog(sdk);
        latestCatalog.current = sdkCatalog;
        setCatalog(sdkCatalog);
        catalogCallback.current?.(sdkCatalog);
        stopPlayerLog = watchPlayer(instance, (message) => switchToBasicVideo(`渲染引擎出错：${message}`));
        stopPlayback = watchPlayback(instance, sdkMedia, (listener) => {
          notifyMediaCreated = listener;
          return () => { if (notifyMediaCreated === listener) notifyMediaCreated = undefined; };
        });
        subscription = instance.event$.subscribe((event) => {
          // 只有 IMS 就绪后才由 SDK 推进播放位置：加载与应用修改时、素材无法播放或已切换基础视频后，SDK 仍可能发出事件，不能改写前端时间。
          if (disposed || active || !instance || basicRequested || mediaFailed || sourceRef.current !== "ims") return;
          if (event.type === "playerSeeked") {
            if (event.data?.currentTime !== undefined) observeFrame(event.data.currentTime);
            if (seekTarget !== null && event.data?.currentTime !== undefined && Math.abs(event.data.currentTime - seekTarget) <= 0.05)
              finishSeek();
            return;
          }
          if (event.type !== "render") return;
          const current = instance.currentTime;
          observeFrame(current);
          if (seekTarget !== null) {
            if (Math.abs(current - seekTarget) > 0.05) return;
          }
          showTime(current);
          if (current >= (latestResolved.current?.duration ?? 0)) {
            clearTimeout(stallTimer);
            track.current?.setTime(current);
            changePlaying(false);
            setStatus("预览结束，点击播放可重播");
          }
        });
        void update();
      })
      .catch((error) => {
        if (!disposed) switchToBasicVideo(`播放器初始化失败：${error instanceof Error ? error.message : "未知错误"}`, error);
      });
    // 定位完成后播放；暂停、更新或卸载时取消尚未开始的播放。
    const play = (start: number) => {
      if (!instance || active || disposed) return;
      cancel();
      // 蒙版可能在 playerSeeked 前触发新时间线。先交给前端时钟记住目标，仍由 finishSeek 启动 SDK。
      playingNow.current = true;
      showTime(start);
      seekTarget = start;
      resumeAfterSeek = true;
      setStatus("正在定位播放位置…");
      if (Math.abs(instance.currentTime - start) < 0.001) finishSeek();
      else {
        instance.pause();
        watchSeek();
        instance.currentTime = start;
      }
    };
    // 输入立即更新游标，一次浏览器绘制只提交最新定位；保持暂停并等待 SDK 确认。
    const seek = (value: number) => {
      if (!instance || active || disposed || !Number.isFinite(value)) return;
      const wasSeeking = seekTarget !== null;
      cancel();
      instance.pause();
      changePlaying(false);
      const target = Math.min(latestResolved.current?.duration ?? 0, Math.max(0, value));
      seekTarget = target;
      confirmedFrame.current = null;
      showTime(target);
      track.current?.setTime(target);
      setStatus("正在定位播放位置…");
      watchSeek();
      seekFrame = requestAnimationFrame(() => {
        seekFrame = undefined;
        if (!instance || disposed) return;
        if (!wasSeeking && Math.abs(instance.currentTime - target) < 0.001) {
          observeFrame(instance.currentTime);
          finishSeek();
        } else instance.currentTime = target;
      });
    };
    ims.current = {
      play: (from) => {
        const current = instance?.currentTime ?? 0;
        play(from ?? (current >= (latestResolved.current?.duration ?? 0) ? 0 : current));
      },
      pause: () => {
        cancel();
        instance?.pause();
        changePlaying(false);
        setStatus("预览已暂停");
        // 游标停在播放器的准确位置，不按 0.1 秒取整。
        if (instance) { showTime(instance.currentTime); track.current?.setTime(instance.currentTime); }
      },
      seek,
    };
    return () => {
      disposed = true;
      controller.abort();
      cancel();
      clearTimeout(applyTimer);
      subscription?.unsubscribe();
      stopPlayerLog?.();
      stopPlayback?.();
      stopMattingWatch?.();
      stopLicenseWatch?.();
      notifyMediaCreated = undefined;
      ims.current = null;
      confirmedFrame.current = null;
      apply.current = null;
      instance?.destroy();
      for (const url of previewImages.values()) URL.revokeObjectURL(url);
      frame?.remove();
    };
  }, [attempt, media, interactive]);

  useEffect(() => {
    // 蒙版就绪状态改变时立即应用，并通过同一 effect 的清理取消旧的延迟提交。
    if (previousMaskReady.current !== maskImages.ready) {
      previousMaskReady.current = maskImages.ready;
      apply.current?.();
      return;
    }
    const timer = window.setTimeout(() => apply.current?.(), 250);
    return () => window.clearTimeout(timer);
  }, [maskImages.ready, playbackKey, draft.frame_mask, draft.split_screen, draft.avatar_effects, previewCenter, avatarSource, media, videoOrder, replacedTexts, previewError]);

  // 无效输入暂停并保留当前帧；修改底层时间线时回到开头，IMS 随后重新应用。
  useEffect(() => {
    if (previewError) activePlayback().pause();
    else {
      // 同时定位画面来源，避免延迟刷新前的旧 SDK 帧把已回零的游标拉回原位置。
      activePlayback().seek(0);
      clock.seek(0);
    }
  }, [media, videoOrder, playbackKey, draft.frame_mask, draft.split_screen, draft.avatar_effects, previewCenter, avatarSource, previewError]);

  // 换画面来源（IMS 就绪或开始应用修改、切换基础视频、基础视频可以播放）时交接：新来源从当前位置接着走，
  // 原来在播放就接着播放，AI 资产与时间轴不跳回开头，播放也不因 IMS 就绪或降级中断。
  useEffect(() => {
    const at = clockTime.current;
    const resume = playingNow.current;
    if (source !== "clock") clock.pause();
    if (resume) activePlayback().play(at);
    else if (at > 0) activePlayback().seek(at);
  }, [source]);

  useEffect(() => () => clock.pause(), [clock]);

  // 选中或调整气泡时，若当前帧看不到它，就停到时段中间。普通播放和手动定位不触发。
  const bubble = sprites.find((clip) => clip.slot === "bubble" && clip.id === selectedId);
  useEffect(() => {
    if (bubble && (clockTime.current < bubble.start || clockTime.current >= bubble.end)) {
      // 单帧区间的中点可能被 SDK 四舍五入到区间外，直接定位到中间帧的起点。
      const frame = Math.floor((bubble.start + bubble.end) * PREVIEW_FPS / 2 + 1e-8);
      activePlayback().seek(frame / PREVIEW_FPS);
    }
  }, [bubble?.id, bubble?.start, bubble?.end]);

  // 独立画布只取一次，等 IMS 确认定位且活动字效已经画好才裁取，完成后由调用方卸载。
  useImperativeHandle(captureRef, () => async (stream) => {
    const element = stage.current;
    const frame = element?.querySelector<HTMLElement>(".template-preview-frame");
    if (!element || !frame || !media || !resolved || duration <= 1) throw new Error("预览无法定位到 1 秒");
    element.dataset.capturing = "";
    try {
      return await captureCoverFrame(frame, seconds => {
        const player = ims.current;
        if (!player) throw new Error("预览播放器不可用");
        player.seek(seconds);
      }, async () => {
        const before = confirmedFrame.current;
        if (before?.frame !== PREVIEW_FPS) throw new Error("播放器未确认第 30 帧，请重试");
        element.dataset.snapshot = "";
        await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
        const image = await captureFrame(frame, stream);
        if (confirmedFrame.current !== before) throw new Error("截图期间预览已变化，请重试");
        return image;
      });
    } finally {
      delete element.dataset.snapshot;
      delete element.dataset.capturing;
    }
  });
  const coverError = maskImages.error || previewError || mediaError || mediaFailures[0] || (basicFallback ? fallbackReason : undefined);
  // 播放控件只在当前视图渲染一次。编辑器的视频来源输入和播放器始终留在原位。
  const progress = <input type="range" aria-label="预览进度" min={0} max={duration} step={0.1} value={Math.min(time, duration)} disabled={!controlsReady} onChange={(event) => activePlayback().seek(Number(event.target.value))} className="template-preview-progress min-w-0 w-full" style={{ "--preview-progress": `${duration > 0 ? time / duration * 100 : 0}%` } as CSSProperties} />;
  const playback = <>
    <span className="min-w-20 text-left text-[11px] font-medium tabular-nums">{time.toFixed(1)} <span className="font-normal text-muted-foreground">/ {duration.toFixed(1)} 秒</span></span>
    <div className="flex items-center gap-1">
      <Hint label="从头重播"><Button type="button" variant="ghost" size="icon-xs" aria-label="从头重播" disabled={!controlsReady || seeking} onClick={() => activePlayback().play(0)}><SkipBack className="size-3.5" /></Button></Hint>
      <Hint label={playing ? "暂停" : "播放"}><Button type="button" aria-label={playing ? "暂停" : "播放"} disabled={!controlsReady || seeking} onClick={() => { if (playing) activePlayback().pause(); else activePlayback().play(); }} variant="ghost" size="icon-sm">{playing ? <Pause className="size-4 fill-current" aria-hidden="true" /> : <Play className="ml-0.5 size-4 fill-current" aria-hidden="true" />}</Button></Hint>
      <Hint label="刷新预览"><Button type="button" variant="ghost" size="icon-xs" aria-label="刷新预览" onClick={() => setAttempt((value) => value + 1)}><RotateCw className="size-3.5" /></Button></Hint>
    </div>
  </>;
  const canvas = <div ref={stage} data-cover-error={coverError}
        data-cover-ready={ready && !failed && !seeking && !coverError && maskImages.ready}
        data-cover-time={time} data-cover-layers={sprites.filter(clip => clip.start <= 1 && clip.end > 1).length} className="template-preview-canvas relative mx-auto w-full overflow-hidden rounded-lg bg-black" style={{ aspectRatio: `${PREVIEW_CANVAS.width} / ${PREVIEW_CANVAS.height}`, maxWidth: `${48 * PREVIEW_CANVAS.width / PREVIEW_CANVAS.height}dvh`, "--preview-ratio": PREVIEW_CANVAS.width / PREVIEW_CANVAS.height } as CSSProperties} aria-label="模板视频预览">
        {/* 播放器与叠加层共用一个按画布比例排布的画面框：全屏时画布撑满屏幕，画面框仍按视频比例居中，字效与选择框随画面缩放而不是按整个屏幕排布。 */}
        <div className="template-preview-frame absolute inset-0 overflow-hidden" onDoubleClick={interactive ? doubleClickVideo : undefined}>
          <div ref={container} className={`template-preview-player absolute inset-0 size-full ${basicFallback ? "invisible" : ""}`} />
          {basicFallback && media && resolved && <BasicVideoPreview ref={basic} media={media} resolved={resolved} order={videoOrder} layout={draft.split_screen} avatarSource={avatarSource} avatarEffects={draft.avatar_effects} previewCenter={previewCenter}
            onTime={(value) => { if (source === "basic") showTime(value); }}
            onReady={() => { setBasicReady(true); setStatus("基础视频已就绪，点击播放查看效果"); }}
            onPlayingChange={(value) => { if (source !== "basic") return; changePlaying(value); setStatus(value ? "正在播放预览…" : "预览已暂停"); }}
            onError={() => { setFailed(true); setStatus("基础视频预览加载失败，请检查视频编码与跨域访问配置后重试。"); }}
            onEnd={() => { if (source !== "basic") return; changePlaying(false); setStatus("预览结束，点击播放可重播"); }} />}
          {showFallbackMask && fallbackMask && <img alt="上下蒙版预览" src={fallbackMask} className="pointer-events-none absolute inset-0 size-full" />}
          {controlsReady && onSelect && draft.tracks.map((item) => {
            const role = item.target;
            if (!isTextTarget(role) || item.enabled === false || boundTexts.has(textKey(role, item.language))) return null;
            const interval = resolved?.tracks[item.id];
            if (!interval || time < interval.start || time >= interval.end) return null;
            const point = draft.split_screen?.enabled && role === "subtitle" && inSplitScreen(resolved?.splitSpans, time) ? draft.split_screen[item.language === "en" ? "subtitleEn" : "subtitle"] : { x: item.editor[`${role}X`], y: item.editor[`${role}Y`] };
            // 气泡按半幅宽度从左上角定位，用约 2:1 的点击区覆盖装饰背景；标题、字幕的 X 是文字中心。
            const label = role === "bubble" ? trackLabel(item, draft.tracks) : `${item.language === "en" ? "英文" : "中文"}${role === "title" ? "标题" : "字幕"}`;
            return <button key={item.id} type="button" aria-label={`选择${label}`} aria-pressed={selectedId === item.id}
              className={cn("absolute rounded-sm border border-dashed hover:border-primary focus-visible:ring-2 focus-visible:ring-ring",
                role === "bubble" ? "w-1/2 aspect-[2/1]" : "w-[90%] -translate-x-1/2",
                selectedId === item.id ? "border-primary" : "border-transparent")}
              style={{ left: `${point.x}%`, top: `${point.y}%`, height: role === "bubble" ? undefined : `${item.editor[`${role}Size`] * 1.5 / PREVIEW_CANVAS.height * 100}%`, minHeight: 12 }}
              onClick={() => onSelect(item.id)} />;
          })}
          {sprites.length > 0 && <SpriteOverlay ref={overlay} clips={sprites} stageAspect={PREVIEW_CANVAS.width / PREVIEW_CANVAS.height} initialTime={clockTime.current} selectedId={selectedId} onMove={onSpriteMove} onSelect={onSelect} />}
        </div>
        {!videoReady && !failed && <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-white/60"><Spinner className="size-6" /></div>}
        {fullscreen && <div className="template-preview-controls absolute bottom-1 left-2 right-10 flex h-8 items-center gap-2 rounded-md bg-card/95 px-2">
          {playback}
          {progress}
        </div>}
        {interactive && <Hint label={fullscreenLabel}>
          <Button type="button" variant="ghost" size="icon-xs" aria-label={fullscreenLabel} title={fullscreen ? fullscreenLabel : undefined}
            onClick={toggleFullscreen} className="template-preview-fullscreen absolute bottom-2 right-2 rounded-[5px] p-0">
            <FullscreenIcon className="size-3" aria-hidden="true" />
          </Button>
        </Hint>}
      </div>;
  if (!onMediaChange) return canvas;
  // 时间轴继续由同一个播放时钟驱动，尺寸变化时仅调整布局。
  const timeline = <div className="template-preview-timeline min-w-0 px-3 pb-1">
    <div className="flex h-8 items-center justify-between gap-2">
      <div className="flex items-center gap-2"><TimelineMark /><h2 className="text-sm font-semibold">时间轴</h2></div>
      <div className="flex gap-3 text-[11px] tabular-nums text-muted-foreground">
        <span>{time.toFixed(1)} / {duration.toFixed(1)} 秒</span>
        <span>{draft.tracks.length + (draft.frame_mask ? 1 : 0) + (draft.avatar_effects?.openingEnabled ? 1 : 0)} 个对象</span>
      </div>
    </div>
    <PreviewTimeline ref={track} rows={timelineRows} onBubbleTiming={onBubbleTiming} disabled={!controlsReady} time={time} duration={duration} selectedId={selectedId} onSelect={onSelect} onSeek={(value) => activePlayback().seek(value)} />
  </div>;
  return <section aria-label="实时预览" className="template-preview-stage flex min-w-0 flex-col">
    <div className="template-preview-monitor relative flex items-center justify-center">
      {canvas}
      <span className="pointer-events-none absolute left-2 top-2 rounded bg-black/50 px-2 py-1 text-[10px] tabular-nums text-white">{PREVIEW_CANVAS.width} × {PREVIEW_CANVAS.height}</span>
    </div>
    <div className="template-preview-controls flex shrink-0 flex-col gap-1">
      {!fullscreen && progress}
      <div className="flex flex-wrap items-center justify-between gap-1 px-2 pb-1">
        {!fullscreen && playback}
        <MasterVideoInput key={videoInputKey} media={media} onChange={onMediaChange} />
      </div>
    </div>
    <div className="relative max-h-24 shrink-0 overflow-y-auto px-2">
      <p role={failed || mediaError ? "alert" : "status"} className={failed || mediaError ? "text-xs text-destructive" : videoReady ? "sr-only" : "text-[11px] text-muted-foreground"}>{mediaError || status}</p>
      {mediaError && !media && <Button type="button" variant="outline" onClick={onRetryMedia}>重试读取视频</Button>}
      {maskImages.error ? <div className="flex items-center gap-2">
        <p role="alert" className="text-xs text-destructive">暂不显示上下蒙版。{maskImages.error}</p>
        <Button type="button" size="sm" variant="outline" onClick={maskImages.retry}>重试蒙版</Button>
      </div> : !maskImages.ready && <p role="status" className="text-xs text-muted-foreground">正在读取蒙版图片…</p>}
      {previewError && <p role="alert" className="text-xs text-destructive">{previewError}</p>}
      {mediaFailures.length > 0 && <div role="alert" className="space-y-1 text-xs text-destructive">{mediaFailures.map((message) => <p key={message}>{message}</p>)}</div>}
      {(failed || mediaFailures.length > 0) && <Button type="button" variant="outline" onClick={() => setAttempt((value) => value + 1)}>重试预览</Button>}
      {basicFallback && <p className="text-[11px] text-muted-foreground">IMS 渲染暂不可用（{fallbackReason}），已切换基础视频预览：AI 资产照常显示，IMS 文字、转场、滤镜与特效暂不显示。</p>}
      {mattingPreview && <p className="text-[11px] text-muted-foreground">{basicFallback ? "SDK 抠像预览不可用，当前保留原视频背景。" : "SDK 本地人物抠像预览，首次加载模型可能较慢；边缘与云端成片可能不一致。"}</p>}
      {basicFallback && <Button type="button" variant="outline" onClick={() => setAttempt((value) => value + 1)}>重试 IMS 预览</Button>}
      {notices.length > 0 && <ul aria-label="时间调整说明" className="space-y-1 text-xs text-muted-foreground">{notices.map((notice, index) => <li key={index}>{notice}</li>)}</ul>}
    </div>
    {timelineHost === undefined ? timeline : timelineHost && createPortal(timeline, timelineHost)}
  </section>;
}

/** 默认顺序使用稳定引用，播放器只在实际排序变化时更新时间线。 */
const defaultVideoOrder = [0, 1, 2];

/** 默认取景使用稳定引用，避免无关重绘重新应用时间线。 */
const defaultPreviewCenter = { x: 50, y: 50 };
