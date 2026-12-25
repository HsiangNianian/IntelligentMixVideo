/** 模板编辑工作区：接收主页选择，协调草稿编辑、快捷键、撤销重做、保存和未保存切换保护。 */
import { SplitScreenEditor } from "./SplitScreenEditor";
import { CIRCLE_AVATAR_OBJECT_ID, defaultCircleAvatar } from "./splitScreen";
import { defaultAvatarEffects } from "./avatarEffects";
import { AvatarCircleControls, AvatarEffectsEditor, AvatarMaskCard, AvatarPreviewControls } from "./AvatarEffectsEditor";
import { defaultAvatarPreview } from "./avatarPreview";
import { useTemplatePreviewModel } from "./useTemplatePreviewModel";
import { spriteTransformAt } from "./timeline";
import { useTemplateHistory } from "./useTemplateHistory";
import { useUpdateBlocker } from "@/lib/update-guard";
import { apiBase } from "@/lib/api-base";
import { beginDiagnostic, briefly } from "@/lib/diagnostics";
import { recovery } from "@/features/updates/recovery";
import { useEffect, useEffectEvent, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Pencil, Redo2, SquarePen, Undo2 } from "lucide-react";
import { Icon } from "@/components/studio/icons";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/Hint";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import * as api from "./api";
import { readCatalog } from "./sdk";
import { activeDraft, boundText, newDraft, toDraft, type CoverInfo, type Draft, type EffectAsset, type Template, type TextRole, type PreviewMedia } from "./model";
import { AppliedEffects, EffectAssets } from "./EffectAssets";
import { isTextTarget } from "./effects";
import { PREVIEW_FPS, addTrack, removeTrack, setBubbleInterval, setBilingual, setTrackTiming, trackDraft, updateTrack } from "./tracks";
import { coverSource, defaultPreviewUrls, readPreviewVideos } from "./media";
import { setTransitionDuration, transitionItems } from "./transitions";
import { TemplateInspector, TransitionInspector, type InspectorTab } from "./TemplateInspector";
import { releaseCoverTab, requestCoverTab } from "./coverCapture";
import { TemplatePreview } from "./TemplatePreview";
import { FrameMaskCard, FrameMaskPanel } from "./FrameMaskPanel";
import { FRAME_MASK_OBJECT_ID, newFrameMask } from "./frameMask";
import { SpriteCatalog, SpriteClips } from "./SpritePanels";
import { SpriteClipInspector } from "./SpriteClipInspector";
import { addClip, asBubble, bindClip, clipSlot, moveClip, removeClip, setClipParameter, setClipTransform, timeClips } from "./clips";
import { useSpriteCatalog } from "./useSpriteCatalog";
import type { TemplateSelection } from "./TemplateHome";
import "./template-workspace.css";
import { Spinner } from "@/components/ui/spinner";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { debugLog, describe } from "@/lib/diagnostics";

/** 素材栏占满高度，右侧上排调节预览和参数宽度，横向分隔线调节下方时间轴高度。窄屏只改变排列，保留播放器与草稿。 */
function WorkspaceColumns({ assets, canvas, inspector }: {
  assets: ReactNode;
  canvas: (timelineHost: HTMLDivElement | null) => ReactNode;
  inspector: ReactNode;
}) {
  const [timelineHost, setTimelineHost] = useState<HTMLDivElement | null>(null);
  const divider = useRef<HTMLDivElement>(null);
  const [minTimeline, setMinTimeline] = useState(15);
  // 工具栏、刻度、标题、字幕、转场各 32px，视频行 80px，底部留白 4px。
  // 按分栏实际高度换算百分比，窄屏隐藏分隔线时不让临时尺寸重置用户的拖动比例。
  useEffect(() => {
    const handle = divider.current;
    const group = handle?.parentElement;
    if (!handle || !group) return;
    const observer = new ResizeObserver(() => {
      const available = group.clientHeight - handle.offsetHeight;
      if (handle.offsetHeight && available > 0) setMinTimeline(Math.min(68, 244 / available * 100));
    });
    observer.observe(group);
    return () => observer.disconnect();
  }, []);
  // 窄屏通过样式隐藏分隔线并纵向排列面板，避免窗口缩放时重复注册分栏。
  return <ResizablePanelGroup orientation="horizontal" className="template-workspace-columns">
    <ResizablePanel id="assets" data-workspace-panel="assets" defaultSize="23%" minSize={268} maxSize="40%">{assets}</ResizablePanel>
    <ResizableHandle aria-label="调整资产与画布宽度" className="template-workspace-handle" />
    <ResizablePanel id="editing" data-workspace-panel="editing" minSize={640}>
      <ResizablePanelGroup orientation="vertical" className="template-workspace-columns">
        <ResizablePanel id="monitor" data-workspace-panel="monitor" minSize="32%">
          <ResizablePanelGroup orientation="horizontal" className="template-workspace-columns">
            <ResizablePanel id="canvas" data-workspace-panel="canvas" minSize={340}>{canvas(timelineHost)}</ResizablePanel>
            <ResizableHandle aria-label="调整画布与参数宽度" className="template-workspace-handle" />
            <ResizablePanel id="inspector" data-workspace-panel="inspector" defaultSize="28%" minSize={280} maxSize="49%">{inspector}</ResizablePanel>
          </ResizablePanelGroup>
        </ResizablePanel>
        <ResizableHandle elementRef={divider} aria-label="调整预览与时间轴高度" className="template-workspace-handle" />
        <ResizablePanel id="timeline" data-workspace-panel="timeline" defaultSize={Math.max(260, Math.min(window.innerHeight * 0.32, 340))} minSize={`${minTimeline}%`}>
          <div ref={setTimelineHost} className="template-workspace-tracks" />
        </ResizablePanel>
      </ResizablePanelGroup>
    </ResizablePanel>
  </ResizablePanelGroup>;
}

/** 导航与主页共享当前编辑状态，不包含可变草稿。 */
export interface EditingState { id: string | null; name: string; dirty: boolean; pendingCovers?: ReadonlyMap<string, string> }

/** 只有成功读取或明确放弃时才替换草稿；保存始终使用当前模板的 ID。 */
export function TemplateWorkspace({ selection = null, deletedTemplate = null, onHome, onOpenRemotion, onEditingState, onOpenRequestChange, onSaved, active = true }: {
  active?: boolean;
  onEditingState?: (state: EditingState | null) => void;
  /** 读取失败时保留目标供重试，成功、取消或删除后解除。 */
  onOpenRequestChange?: (pending: boolean) => void;
  /** 模板写入或封面发布成功后通知主页刷新列表。 */
  onSaved?: () => void;
  selection?: TemplateSelection | null;
  deletedTemplate?: TemplateSelection | null;
  onHome: () => void;
  /** 回到字效工作区修改资产本身（颜色、动画等不在模板里调整的参数）。 */
  onOpenRemotion?: () => void;
}) {
  // 设置页可以切换服务，仍在编辑的模板和封面修订只属于读取或保存它们的服务。
  const [current, setCurrent] = useState<(Template & { address: string; coverError?: string }) | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState<{ field: "name" | "description"; value: string } | null>(null);
  const [media, setMedia] = useState<PreviewMedia>();
  const playhead = useRef<() => number>(null);
  const [mediaChanged, setMediaChanged] = useState(false);
  // 同一模板只保留最新的取帧任务。切换模板后，上一张封面可继续发布。
  const coverJobs = useRef(new Map<string, AbortController>());
  const [pendingCovers, setPendingCovers] = useState<ReadonlyMap<string, string>>(() => new Map());
  const coverRevision = current?.cover?.revision ?? current?.template_id;
  const covering = current && pendingCovers.get(current.template_id) === coverRevision;
  const coverError = current?.coverError;
  const address = apiBase();
  const [mediaError, setMediaError] = useState("");
  const [mediaAttempt, setMediaAttempt] = useState(0);
  const [baseline, setBaseline] = useState("");
  const [catalog, setCatalog] = useState<EffectAsset[]>(() => readCatalog());
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const formLocked = busy || loading;
  const [maskUploading, setMaskUploading] = useState(false);
  const [error, setError] = useState("");
  const [assetError, setAssetError] = useState("");
  const [action, setAction] = useState<TemplateSelection | null>(null);
  const [openRequest, setOpenRequest] = useState<TemplateSelection | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [assetSource, setAssetSource] = useState("effects");
  const [target, setTargetId] = useState<string | null>("title");
  const inspectorId = useId();
  const [inspectorPage, setInspectorPage] = useState<"objects" | "layout">("objects");
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("timing");
  const [spriteTab, setSpriteTab] = useState<InspectorTab>("appearance");
  const [textTarget, setTextTarget] = useState<TextRole>("title");
  const lastTextTrack = useRef<string | null>("title");
  const lock = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const mounted = useRef(false);
  const handledSelection = useRef<TemplateSelection | null>(null);
  const spriteCatalog = useSpriteCatalog((draft?.clips.length ?? 0) > 0, active);
  const { hiddenClips, visibleDraft, previewSelection, previewDraft, preview, previewLength, spriteClips, coverAssetsReady, transitionRandom, setTransitionRandom } = useTemplatePreviewModel(draft, media, spriteCatalog.assets);
  const history = useTemplateHistory(draft && {
    draft, target, lastTextTrack: lastTextTrack.current, textTarget, inspectorPage, inspectorTab, spriteTab, transitionRandom,
  }, (snapshot) => {
    setDraft(snapshot.draft);
    setTargetId(snapshot.target);
    lastTextTrack.current = snapshot.lastTextTrack;
    setTextTarget(snapshot.textTarget);
    setInspectorPage(snapshot.inspectorPage);
    setInspectorTab(snapshot.inspectorTab);
    setSpriteTab(snapshot.spriteTab);
    setTransitionRandom(snapshot.transitionRandom);
    setError("");
  });
  const circleAvatar = !!draft?.split_screen?.enabled && draft.split_screen.layout === "circle";
  const avatarPreview = draft?.avatar_preview ?? defaultAvatarPreview;
  const avatarPreviewControls = <AvatarPreviewControls disabled={formLocked} source={avatarPreview.source} center={target === "avatar-mask" || circleAvatar ? avatarPreview : undefined}
    onSourceChange={(source) => { if (draft) editTrack(() => ({ ...draft, avatar_preview: { ...defaultAvatarPreview, source } })); }}
    onCenterChange={(point) => { if (draft) editTrack(() => ({ ...draft, avatar_preview: { ...avatarPreview, ...point } })); }} />;
  const timedDraft = useMemo(() => draft && preview.timeline ? timeClips(draft, preview.timeline) : draft, [draft, preview.timeline]);
  const timedClips = timedDraft ? activeDraft(timedDraft).clips : undefined;
  const dirty = draft !== null && (current === null || mediaChanged || JSON.stringify(draft) !== baseline || (editing !== null && editing.value !== draft[editing.field]));
  useUpdateBlocker("模板正在处理", busy || loading || maskUploading || pendingCovers.size > 0);
  useEffect(() => { recovery.template = current ? { templateId: current.template_id } : null; }, [current]);
  useEffect(() => { onOpenRequestChange?.(openRequest !== null); }, [openRequest, onOpenRequestChange]);
  useEffect(() => { onEditingState?.(draft ? { id: current?.template_id ?? null, name: draft.name, dirty, pendingCovers } : null); }, [draft?.name, !!draft, current?.template_id, dirty, pendingCovers, onEditingState]);
  const selectedTrack = draft?.tracks.find((track) => track.id === target);
  const assetTrack = selectedTrack ?? draft?.tracks.find((track) => track.id === lastTextTrack.current);
  const selectedDraft = draft && selectedTrack ? trackDraft(draft, selectedTrack) : null;
  // IMS 对象与 Remotion 片段共用一个选中状态，右栏只显示其中一种设置。
  // 文字被 Remotion 字效接管后，选中该文字对象就是选中字效：右栏、时间轴与预览都以字效为准，IMS 面板不再混用。
  const effectiveTarget = draft?.clips.find((clip) => boundText(draft.tracks, clip)?.id === target)?.id ?? target;
  // 面板编辑原始规则，避免百分比起点或到片尾被本次预览的秒数替代。
  const selectedClip = draft?.clips.find((clip) => clip.id === effectiveTarget && (clip.transition_boundary !== undefined || clip.fixed_text !== undefined)) ?? timedClips?.find((clip) => clip.id === effectiveTarget);
  const clipText = selectedClip && draft ? boundText(draft.tracks, selectedClip) : undefined;
  const selectedText = clipText ?? selectedTrack;
  const bilingualTarget = selectedText?.target === "title" || selectedText?.target === "subtitle" ? selectedText.target : undefined;
  const english = draft?.tracks.find((track) => track.target === bilingualTarget && track.language === "en");
  // 中英文对象共用双语字效时，任何一个对象的面板都不能单独关闭翻译。
  const bilingualRequired = !!bilingualTarget && draft?.clips.some((clip) => clip.text_target === bilingualTarget && clip.language !== "en"
    && spriteCatalog.assets?.some((asset) => asset.id === clip.sprite_id && asset.bilingual)) === true;

  // 固定文字只允许移除绑定的字效。布局页和转场列表不代表选中了某个可删除的对象。
  const editingLocked = formLocked || maskUploading || !!editing;
  const removable = !editingLocked && inspectorPage === "objects" && (
    !!selectedClip || (!!selectedTrack && selectedTrack.target !== "title" && selectedTrack.target !== "subtitle")
    || (target === FRAME_MASK_OBJECT_ID && !!draft?.frame_mask) || (target === "avatar-mask" && !!draft?.avatar_effects?.openingEnabled)
  );

  // 仅在当前编辑页接管快捷键。输入框保留原生撤销；时间轴和预览定位框也用 slider 语义，允许删除选中对象。
  const shortcut = useEffectEvent((event: KeyboardEvent) => {
    const key = event.key.toLowerCase();
    const command = event.ctrlKey || event.metaKey;
    const deleting = !command && !event.shiftKey && !event.repeat && (key === "delete" || key === "backspace");
    if (!deleting && !(command && (key === "s" || key === "z" || key === "y"))) return;
    if (!draft || event.defaultPrevented || event.isComposing || event.altKey || history.isDragging()
      || document.querySelector('[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]')) return;
    const focus = event.target instanceof Element ? event.target : document.activeElement;
    if (focus && focus !== document.body && !form.current?.contains(focus)) return;
    // 表单保存会一并提交当前名称或描述；输入框仍自行处理删除和撤销。
    if (command && key === "s") { event.preventDefault(); form.current?.requestSubmit(); return; }
    if (editingLocked || lock.current || focus?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="spinbutton"]')) return;
    if (command && (key === "z" || (key === "y" && !event.shiftKey))) {
      event.preventDefault();
      history.step(key === "y" || event.shiftKey ? "redo" : "undo");
    } else if (deleting && removable && effectiveTarget && !focus?.closest('[data-slot="slider"], [role="switch"], [role="radio"], [data-slot="toggle-group"]')) {
      event.preventDefault();
      removeObject(effectiveTarget);
    }
  });
  useEffect(() => {
    if (!active) return;
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [active]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // 切换服务或卸载时停止旧服务的取帧和上传，避免把图片发到另一台服务。
  useEffect(() => {
    const jobs = coverJobs.current;
    return () => { for (const job of jobs.values()) job.abort(); };
  }, [address]);

  // 主页删除模板后取消对应读取、清空对应编辑区，删除其他模板不影响当前草稿。
  useEffect(() => {
    if (!deletedTemplate) return;
    if (deletedTemplate.templateId) coverJobs.current.get(deletedTemplate.templateId)?.abort();
    if (openRequest?.templateId === deletedTemplate.templateId) {
      setOpenRequest(null); setLoading(false); setError("");
    }
    if (!current || deletedTemplate.templateId !== current.template_id) return;
    history.reset();
    setCurrent(null); setDraft(null); setEditing(null); setBaseline(""); setError("");
  }, [deletedTemplate, current, openRequest]);

  // 默认地址（本机保存的本地视频优先）与弹窗均读取真实元数据；已选择来源时不再启动默认读取。
  useEffect(() => {
    if (!draft || media) return;
    const controller = new AbortController();
    setMediaError("");
    void defaultPreviewUrls().then((urls) => readPreviewVideos(urls, controller.signal)).then((sources) => {
      if (!controller.signal.aborted) setMedia(sources);
    }).catch((reason: unknown) => {
      if (controller.signal.aborted) return;
      setMediaError(reason instanceof Error ? reason.message : "预览视频读取失败");
      debugLog("模板编辑", `读取预览视频失败：${describe(reason)}`);
    });
    return () => controller.abort();
  }, [!!draft, draft?.name, current?.template_id, media, mediaAttempt]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // 主页的新选择逐次消费，保存或读取期间等待当前操作结束。
  useEffect(() => {
    if (!selection || handledSelection.current === selection || loading || busy) return;
    handledSelection.current = selection;
    setOpenRequest(null);
    setError("");
    if (selection.templateId && selection.templateId === current?.template_id && current.address === address) return;
    if (dirty) setAction(selection);
    else setOpenRequest(selection);
  }, [selection, loading, busy, current, dirty, address]);

  // 每次读取拥有独立取消信号；迟到响应、卸载及 StrictMode 重建都不能替换当前草稿。
  useEffect(() => {
    if (!openRequest) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    const read = async () => {
      try {
        const template = openRequest.templateId !== null
          ? await api.getTemplate(openRequest.templateId, controller.signal)
          : null;
        if (controller.signal.aborted) return;
        const next = template ? toDraft(template) : {
          ...newDraft(),
          name: openRequest.templateId === null ? openRequest.name : "",
          description: openRequest.templateId === null ? openRequest.description : "",
        };
        setCurrent(template && { ...template, address });
        setMediaChanged(false);
        history.reset();
        setDraft(next);
        setEditing(null);
        setMedia(undefined);
        setBaseline(JSON.stringify(next));
        setTargetId(next.tracks[0]?.id ?? null);
        setSpriteTab("appearance");
        setInspectorPage("objects");
        const initialText = next.tracks.find((track) => isTextTarget(track.target));
        lastTextTrack.current = initialText?.id ?? null;
        setTextTarget(initialText && isTextTarget(initialText.target) ? initialText.target : "title");
        setAction(null);
        setOpenRequest(null);
      } catch (reason) {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "模板读取失败，请重试");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void read();
    return () => controller.abort();
  }, [openRequest, attempt]);

  /** 同一字效可以通过片段或绑定文字选中；普通切换到别的对象才重置页签。 */
  function setTarget(next: string | null) {
    if (next !== selectedClip?.id && next !== clipText?.id) setSpriteTab("appearance");
    setTargetId(next);
  }

  /** 资产和已添加对象共用选中状态，文字资产沿用最近选择的文字对象。 */
  function selectTarget(next: string) {
    if (next === CIRCLE_AVATAR_OBJECT_ID) {
      setInspectorPage("layout");
      return;
    }
    setInspectorPage("objects");
    setTarget(next);
    const clip = draft?.clips.find((item) => item.id === next);
    const selected = draft?.tracks.find((track) => track.id === next) ?? (draft && clip ? boundText(draft.tracks, clip) : undefined);
    if (selected && isTextTarget(selected.target)) { setTextTarget(selected.target); lastTextTrack.current = selected.id; }
  }

  /** 添加资产失败时使用提示框；参数错误显示在工作区，失败时保留当前草稿。 */
  function editTrack(change: () => Draft, addingAsset = false) {
    // 元数据失焦可在下拉框打开时触发保存，锁定后不再接受迟到的选择，也不写入撤销历史。
    if (lock.current || formLocked) return;
    try {
      const next = change();
      history.record(next);
      setDraft(next);
      setError("");
      if (addingAsset) setInspectorPage("objects");
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "轨道修改失败";
      if (addingAsset) setAssetError(message);
      else setError(message);
    }
  }

  /** 气泡的固定文案属于这次摆放，标题和字幕的预览文案仍由对应语言的文字对象持有。 */
  function editClipText(value: string, translated = false) {
    if (!draft || !selectedClip) return;
    editTrack(() => {
      if (selectedClip.fixed_text !== undefined) {
        const key = translated ? "fixed_text_en" : "fixed_text";
        return { ...draft, clips: draft.clips.map((clip) => clip.id === selectedClip.id ? { ...clip, [key]: value } : clip) };
      }
      const text = translated ? english : clipText;
      if (!text || (text.target !== "title" && text.target !== "subtitle")) throw new Error("请先选择对应的文字对象");
      const edit = trackDraft(draft, text);
      return updateTrack(draft, text.id, { ...edit, editor: { ...edit.editor, [text.target]: value,
        ...(text.target === "title" ? { titleKeyword: "" } : {}) } });
    });
  }

  /** 移除按钮与快捷键只删除本次摆放。绑定字效优先使用片段 ID，保留标题和字幕本身。 */
  function removeObject(id: string) {
    if (!draft) return;
    history.finish();
    const clip = draft.clips.find((item) => item.id === id);
    if (clip) editTrack(() => removeClip(draft, id));
    else if (id === "avatar-mask" && draft.avatar_effects?.openingEnabled)
      editTrack(() => ({ ...draft, avatar_effects: { ...draft.avatar_effects!, openingEnabled: false } }));
    else editTrack(() => removeTrack(draft, id));
    if (clip?.transition_boundary !== undefined || draft.tracks.some((item) => item.id === id && item.target === "transition")) setTarget("transitions");
    else if (id === effectiveTarget) setTarget(null);
    if (lastTextTrack.current === id) {
      lastTextTrack.current = draft.tracks.find((item) => item.target === "title" && item.language !== "en")?.id ?? null;
      setTextTarget("title");
    }
  }

  /** 先在点击事件中取得浏览器授权；桌面走原生截图，失败不影响模板写入。 */
  function beginSnapshot() {
    return requestCoverTab().then(stream => ({ stream, error: "" }), reason => ({ stream: undefined, error: String(reason) }));
  }

  /** 用保存时的画面独立取帧。后台回执只更新对应修订的封面，不回写草稿、播放位置或保存基线。 */
  async function publish(saved: Template, tab?: ReturnType<typeof beginSnapshot>) {
    const id = saved.template_id;
    const revision = saved.cover?.revision ?? id;
    const job = new AbortController();
    coverJobs.current.get(id)?.abort();
    coverJobs.current.set(id, job);
    setPendingCovers(items => new Map(items).set(id, revision));
    // 迟到的成功和失败均不能覆盖其他模板或新修订的状态。
    const finish = (result: { cover: CoverInfo } | { coverError: string }) => {
      if (job.signal.aborted || !mounted.current || apiBase() !== address) return;
      setCurrent(item => item?.address === address && item.template_id === id && (item.cover?.revision ?? id) === revision
        ? { ...item, coverError: undefined, ...result } : item);
      if ("cover" in result) onSaved?.();
    };
    try {
      if (!saved.cover) throw new Error("请升级模板服务并重试");
      const { source, publishedRevision } = saved.cover;
      const published = await api.publishCover(id, revision, async () => {
        if (source === "unavailable") throw new Error("请在编辑器选择原视频并保存");
        const grant = await tab;
        job.signal.throwIfAborted();
        if (grant?.error) throw new Error(grant.error);
        const { capturePreviewCover, captureHomeCover } = await import("./homeCoverCapture");
        // 重试时若编辑器已换用其他素材，按保存的来源恢复，不替换当前预览。
        if (!media || !coverAssetsReady || await coverSource(media) !== source)
          return captureHomeCover(saved, job.signal, grant?.stream, transitionRandom);
        return capturePreviewCover({ draft: toDraft(saved), media, assets: spriteCatalog.assets ?? [], transitionRandom, stream: grant?.stream }, job.signal);
      }, publishedRevision === revision, job.signal);
      finish({ cover: { source, url: published.url, revision: published.revision, publishedRevision: published.revision } });
    } catch (reason) {
      finish({ coverError: reason instanceof Error ? reason.message : "请重试" });
    } finally {
      if (tab) void tab.then(({ stream }) => releaseCoverTab(stream));
      // 同一模板再次保存可能复用修订号，只有当前任务可以结束进度和更新门禁。
      if (coverJobs.current.get(id) === job) {
        coverJobs.current.delete(id);
        if (mounted.current) setPendingCovers(items => {
          const next = new Map(items);
          next.delete(id);
          return next;
        });
      }
    }
  }

  /** 取消确认后继续保留当前草稿。 */
  function cancelOpening() {
    setAction(null); setOpenRequest(null); setError("");
  }

  /** 单独重试已保存的画面，已有 PNG 时直接重传，无须再次申请标签页。 */
  function retryCover() {
    if (!current || !coverRevision || lock.current || coverJobs.current.has(current.template_id)) return;
    const switched = current.address !== apiBase();
    if (switched || dirty) {
      setCurrent({ ...current, coverError: switched ? "服务地址已切换，请在原服务重试" : "请先保存当前修改" });
      return;
    }
    const saved = current.cover ? current : { ...current, cover: { revision: current.template_id, source: "builtin", publishedRevision: "", url: "" } };
    const needsCapture = saved.cover?.source !== "unavailable" && !api.hasCoverBlob(saved.template_id, coverRevision);
    void publish(saved, needsCapture ? beginSnapshot() : undefined);
  }

  /** 成功保存响应建立新基线；失败保留原草稿和待切换目标，不自动重发。 */
  async function persist(nextSelection?: TemplateSelection) {
    const trace = beginDiagnostic("前端模板", "保存模板");
    if (!draft || lock.current || loading || maskUploading) {
      trace.finish("未执行：没有模板草稿，或仍在加载、上传、保存", "警告");
      return;
    }
    if (editing?.field === "name" && !editing.value.trim()) { trace.finish("校验失败：模板名称为空", "警告"); setError("请输入模板名称"); return; }
    // 失焦、快捷键和表单提交共用这份草稿，校验或保存失败时也保留刚提交的输入。
    const savingDraft = editing ? { ...draft, [editing.field]: editing.value.trim() } : draft;
    if (editing) {
      setEditing(null);
      history.record(savingDraft);
      setDraft(savingDraft);
    }
    // 时间输入保留局部编辑值，写入前检查；模板配置继续由 saveTemplate 校验。
    const timingInputs = form.current?.querySelectorAll<HTMLInputElement>('[aria-label="轨道时间设置"] input');
    if (timingInputs && [...timingInputs].some((input) => !input.checkValidity())) {
      trace.finish("校验失败：轨道时间无效，未提交", "警告");
      if (selectedClip) setSpriteTab("timing");
      else setInspectorTab("timing");
      return;
    }
    const transitionInput = form.current?.querySelector<HTMLInputElement>('[aria-label="转场时间设置"] input[type="number"]');
    if (transitionInput && !transitionInput.checkValidity()) { trace.finish("校验失败：转场时间无效，未提交", "警告"); transitionInput.reportValidity(); return; }
    // 数字人输入有独立字符串草稿；按钮、快捷键和元数据自动保存都不能把未完成输入当成旧有效值保存。
    const avatarInput = [...(form.current?.querySelectorAll<HTMLInputElement>('input[data-avatar-effect]') ?? [])].find((input) => !input.checkValidity());
    if (avatarInput) { trace.finish("校验失败：数字人参数无效，未提交", "警告"); avatarInput.reportValidity(); return; }
    if (current && current.address !== address) {
      trace.finish("服务地址已切换，未提交", "警告");
      setError("服务地址已切换，请在原服务保存当前模板");
      return;
    }
    const visual = !current || mediaChanged || JSON.stringify({ ...savingDraft, name: "", description: "" })
      !== JSON.stringify({ ...toDraft(current), name: "", description: "" });
    let tab = visual && media ? beginSnapshot() : undefined;
    history.finish();
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      // Remotion 字效保存文字区间，转场保留自身时长，与 IMS 对象在同一次请求里保存。
      let saveDraft = preview.timeline ? timeClips(savingDraft, preview.timeline, "save") : savingDraft;
      // 撤销到旧模板时要显式恢复无描边的全时段头像。省略消息会让服务端保留上次保存的设置。
      if (current?.split_screen?.circleAvatar && saveDraft.split_screen && !saveDraft.split_screen.circleAvatar) {
        saveDraft = { ...saveDraft, split_screen: { ...saveDraft.split_screen, circleAvatar: { ...defaultCircleAvatar } } };
      }
      const source = visual ? await coverSource(media).catch(() => "unavailable") : undefined;
      if (apiBase() !== address) throw new Error("服务地址已切换，请在原服务保存当前模板");
      trace.step("前端校验通过，提交模板与轨道配置");
      const saved = await trace.run(() => api.saveTemplate(
        setTransitionDuration(saveDraft, savingDraft.transition_duration_seconds), current?.template_id, !!current?.frame_mask, source,
      ));
      trace.step(`模板 ${saved.template_id} 已保存`);
      if (!mounted.current) { trace.finish("保存已完成，页面已卸载，跳过界面更新"); return; }
      if (nextSelection) setAction(null);
      setMediaChanged(false);
      const next = toDraft(saved);
      setCurrent(item => {
        // 仅修改名称或说明的保存响应可能早于封面发布生成，晚于发布回执到达。
        const cover = item?.cover;
        if (!visual && item?.address === address && item.template_id === saved.template_id && cover
          && cover.revision === saved.cover?.revision && cover.publishedRevision === cover.revision)
          return { ...saved, address, cover };
        return { ...saved, address };
      });
      // 服务端没有规范化改动时沿用原草稿引用，保存不必让可见播放器重新载入同一条时间线。
      const savedBaseline = JSON.stringify(next);
      setDraft(savedBaseline === JSON.stringify(savingDraft) ? savingDraft : next);
      setBaseline(savedBaseline);
      if (visual && apiBase() === address) {
        trace.step("画面已变化，后台更新封面");
        void trace.run(() => publish(saved, tab));
        tab = undefined; // 共享轨道由封面任务释放，保存失败时仍由下方 finally 释放。
      }
      onSaved?.();
      toast.success(`模板「${saved.name}」已保存`);
      trace.finish("草稿基线已更新，保存完成");
      if (nextSelection) { setOpenRequest(nextSelection); setAttempt((value) => value + 1); }
    } catch (reason) {
      trace.finish(`保存失败，保留草稿：${briefly(reason)}`, "错误");
      if (mounted.current) setError(reason instanceof Error ? reason.message : "保存失败，请重试");
    } finally {
      if (tab) void tab.then(({ stream }) => releaseCoverTab(stream));
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  // 双语状态仍归文字对象所有，两种外观面板共用同一组控件。
  const bilingualControls = draft && bilingualTarget && <div className="space-y-2 border-b px-4 py-3">
    <div className="flex items-center justify-between gap-3">
      <Label htmlFor={`${inspectorId}-bilingual`} className="cursor-pointer text-xs font-medium">中英双语</Label>
      <Switch id={`${inspectorId}-bilingual`} checked={!!english && english.enabled !== false} disabled={bilingualRequired && !!english && english.enabled !== false} onCheckedChange={(enabled) => {
        if (!enabled && bilingualRequired) return;
        editTrack(() => {
          const next = setBilingual(draft, bilingualTarget, enabled);
          if (!enabled && selectedText?.language === "en") {
            const chinese = next.tracks.find((track) => track.target === bilingualTarget && track.language !== "en")!;
            setTarget(chinese.id); lastTextTrack.current = chinese.id;
          }
          return next;
        });
      }} />
    </div>
    <p className="text-[11px] text-muted-foreground">{bilingualRequired
      ? "双语字效已自动启用中英双语，合成时会翻译实际文案。若要关闭，请先移除该双语字效。"
      : "开启后，合成时会翻译实际文案并显示英文；关闭时不翻译此对象，也不输出英文。"}</p>
    {selectedText?.language === "en" && <p className="text-[11px] text-muted-foreground">时间跟随中文{bilingualTarget === "title" ? "标题" : "字幕"}，合成时自动翻译实际文案。</p>}
  </div>;

  return (
    <div className={cn("@container min-w-0", draft ? "flex flex-col gap-2 lg:h-full" : "flex min-h-full flex-col gap-3")}>
      {current && !covering && (coverError || (current.cover && current.cover.revision !== current.cover.publishedRevision)) && <div role="alert" className="flex items-center gap-2 text-sm text-warning">
        <span>封面更新失败{coverError ? ` · ${coverError}` : ""}</span><Button type="button" variant="outline" size="sm" disabled={busy || loading} onClick={retryCover}>重试</Button>
      </div>}
      {error && !action && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
      {openRequest && error && !action && <Button type="button" variant="outline" disabled={loading} onClick={() => setAttempt((value) => value + 1)}>重试打开模板</Button>}
      {loading && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner />正在读取模板…</p>}
      {!draft ? !openRequest && (
        <section aria-label="模板编辑入口" className="flex flex-1">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><SquarePen aria-hidden="true" /></EmptyMedia>
              <EmptyTitle>还没有打开模板</EmptyTitle>
              <EmptyDescription>请从主页选择已有模板或创建新模板。</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button type="button" variant="outline" onClick={onHome}>前往主页</Button>
            </EmptyContent>
          </Empty>
        </section>
      ) : (
        <form ref={form} {...history.bindings} noValidate className="template-workspace min-h-0 flex-1 overflow-hidden" onSubmit={(event) => { event.preventDefault(); void persist(); }}>
          <fieldset disabled={formLocked} className="min-w-0 disabled:opacity-60">
            <section aria-label="模板信息" className="template-workspace-header flex flex-wrap items-center justify-between gap-2 px-2 py-1.5 sm:px-3">
              <dl className="flex min-w-0 flex-1 flex-col gap-1 max-sm:basis-full sm:flex-row sm:items-center sm:gap-4">
                {(["name", "description"] as const).map((field) => {
                  const label = field === "name" ? "模板名称" : "模板描述";
                  return <div key={field} className="flex h-8 min-w-0 items-center gap-1 sm:max-w-[49%]">
                    <dt className="sr-only">{label}</dt>
                    <dd className={cn("min-w-0", editing?.field === field && (field === "description" ? "w-[max(25%,12rem)] max-w-full" : "flex-1"))}>
                      {editing?.field === field ? <Input autoFocus aria-label={label} value={editing.value}
                        required={field === "name"} maxLength={field === "name" ? 100 : 1000} className="h-8 w-full"
                        onChange={(event) => setEditing({ field, value: event.target.value })}
                        onBlur={() => {
                          if (editing.value.trim() === draft[field]) setEditing(null);
                          else void persist();
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Escape") { event.preventDefault(); setEditing(null); setError(""); }
                          if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.blur(); }
                        }} />
                        : <span aria-label={label} className={field === "name" ? "block truncate text-sm font-semibold sm:text-base" : "block truncate text-[11px] text-muted-foreground"}>{draft[field] || "暂无模板描述"}</span>}
                    </dd>
                    {editing?.field !== field && <Hint label={`编辑${label}`}><Button type="button" variant="ghost" size="icon-xs" aria-label={`编辑${label}`}
                      onClick={() => { setEditing({ field, value: draft[field] }); setError(""); }}><Pencil className="size-3" aria-hidden="true" /></Button></Hint>}
                  </div>;
                })}
              </dl>
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-1">
                  <Hint label="撤销（Ctrl+Z / ⌘Z）"><Button type="button" variant="ghost" size="icon-sm" aria-label="撤销" aria-keyshortcuts="Control+Z Meta+Z" disabled={editingLocked || !history.canUndo} onClick={() => history.step("undo")}><Undo2 /></Button></Hint>
                  <Hint label="重做（Ctrl+Y / ⇧⌘Z）"><Button type="button" variant="ghost" size="icon-sm" aria-label="重做" aria-keyshortcuts="Control+Y Control+Shift+Z Meta+Shift+Z" disabled={editingLocked || !history.canRedo} onClick={() => history.step("redo")}><Redo2 /></Button></Hint>
                  <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-line" />
                  <Hint label="删除所选（Delete / Backspace）"><Button type="button" variant="ghost" size="icon-sm" aria-label="删除所选" aria-keyshortcuts="Delete Backspace" disabled={!removable || !effectiveTarget} className="hover:bg-destructive/10 hover:text-destructive" onClick={() => { if (removable && effectiveTarget) removeObject(effectiveTarget); }}><Icon name="trash-bin-minimalistic" className="size-4" /></Button></Hint>
                </div>
                {covering && <span role="status" className="text-[11px] text-muted-foreground">封面更新中…</span>}
                <span className={cn("template-workspace-status flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium", dirty ? "bg-warning/12 text-warning" : "bg-success/12 text-success")}><span className={`size-1.5 rounded-full ${dirty ? "bg-warning" : "bg-success"}`} />{current ? dirty ? "有未保存的修改" : "已保存" : "新模板 · 尚未保存"}</span>
                <Button data-update-draft={`模板 · ${draft.name || "未命名模板"}`} data-update-invalid-only={!dirty || undefined} type="submit" disabled={maskUploading} className="template-workspace-save h-8 gap-1.5 rounded-full px-4 text-sm">{busy ? <Spinner /> : <Icon name="check-circle" variant="duotone" className="size-4" />}{busy ? "正在保存…" : "保存模板"}</Button>
              </div>
            </section>
            <WorkspaceColumns
              assets={<aside className="template-workspace-assets h-full min-w-0 overflow-y-auto">
                <div className="sticky top-0 z-10 border-b border-line bg-card px-3 py-2" role="tablist" aria-label="素材来源">
                  <div className="grid w-full grid-cols-3 gap-1 rounded-full bg-raised p-1">
                    <button type="button" role="tab" aria-selected={assetSource === "effects"} className="studio-source-tab" onClick={() => setAssetSource("effects")}>特效素材</button>
                    <button type="button" role="tab" aria-selected={assetSource === "ai"} className="studio-source-tab" onClick={() => { setAssetSource("ai"); spriteCatalog.open(); }}>AI 资产</button>
                    <button type="button" role="tab" aria-selected={assetSource === "masks"} className="studio-source-tab" onClick={() => setAssetSource("masks")}>蒙版</button>
                  </div>
                </div>
                <div hidden={assetSource !== "effects"}><EffectAssets editor={assetTrack?.editor} catalog={catalog} textTarget={textTarget} textTracks={visibleDraft!.tracks} selectedText={lastTextTrack.current} onSelectText={selectTarget} textEditor={draft.tracks.find((track) => track.id === lastTextTrack.current)?.editor} onTextTarget={(role) => {
                  setTextTarget(role);
                  const text = draft.tracks.find((track) => track.target === role);
                  setTarget(text?.id ?? null);
                  lastTextTrack.current = text?.id ?? null;
                }} onAsset={(asset, role) => editTrack(() => {
                  if (asset.category === "vfx/normal" && draft.clips.some((clip) => clipSlot(clip, spriteCatalog.assets?.find((item) => item.id === clip.sprite_id)) === "vfx"))
                    throw new Error("画面特效最多一个，已添加的 Remotion 视频特效也占用这个名额，请先移除");
                  const result = addTrack(draft, asset, role, lastTextTrack.current ?? undefined);
                  setTarget(result.id);
                  const added = result.draft.tracks.find((track) => track.id === result.id)!;
                  if (isTextTarget(added.target)) { setTextTarget(added.target); lastTextTrack.current = added.id; }
                  return result.draft;
                }, true)} /></div>
                <div hidden={assetSource !== "ai"}><SpriteCatalog catalog={spriteCatalog} placed={new Set(draft.clips.map((clip) => clip.sprite_id))} onAdd={(asset, role) => editTrack(() => {
                  // 取播放头所在帧，结束位置落到最后一帧，避免插入到片外或跳回开头。
                  const frame = Math.floor((playhead.current?.() ?? 0) * PREVIEW_FPS + 1e-8);
                  const start = Math.max(0, Math.min(frame, Math.round(previewLength * PREVIEW_FPS) - 1)) / PREVIEW_FPS;
                  const next = addClip(draft, asset, spriteCatalog.assets ?? [], role ?? textTarget,
                    draft.tracks.find((track) => track.id === lastTextTrack.current)?.language, Number(start.toFixed(3)));
                  setTarget(next.clips.at(-1)!.id);
                  return next;
                }, true)} /></div>
                <div hidden={assetSource !== "masks"}><FrameMaskCard mask={draft.frame_mask} onSelect={() => {
                  if (!draft.frame_mask) editTrack(() => ({ ...draft, frame_mask: newFrameMask() }));
                  selectTarget(FRAME_MASK_OBJECT_ID);
                }} /><AvatarMaskCard onSelect={() => {
                  if (!draft.avatar_effects?.openingEnabled) editTrack(() => ({ ...draft, avatar_effects: { ...defaultAvatarEffects(), ...draft.avatar_effects, openingEnabled: true } }));
                  selectTarget("avatar-mask");
                }} /></div>
              </aside>}
              canvas={(timelineHost) => <main className="template-workspace-canvas h-full min-w-0">
                <TemplatePreview timelineHost={timelineHost} playheadRef={playhead} draft={previewDraft!} media={media} avatarSource={avatarPreview.source} previewCenter={avatarPreview} resolved={preview.timeline} mediaError={mediaError || preview.error} onRetryMedia={() => setMediaAttempt((value) => value + 1)} onMediaChange={(next) => {
                  if (media?.every((item, i) => item.url === next[i].url)) {
                    // 来源缺失时，用户在弹窗确认当前三个视频后也应能重新保存来源。
                    if (current?.cover?.source === "unavailable") setMediaChanged(true);
                    return;
                  }
                  setMediaChanged(true); setMedia(next); setMediaError("");
                  if (draft.avatar_preview) editTrack(() => ({ ...draft, avatar_preview: { ...avatarPreview, x: 50, y: 50 } }));
                }} onBubbleTiming={(id, start, end) => editTrack(() => setBubbleInterval(draft, id, start, end, previewLength))}
                videoInputKey={current?.template_id ?? draft.name} onCatalog={setCatalog} selectedId={inspectorPage === "layout" && circleAvatar ? CIRCLE_AVATAR_OBJECT_ID : effectiveTarget} selectionTargets={previewSelection?.targets} onSelect={(id) => { selectTarget(previewSelection?.targets.get(id) ?? id); }} sprites={spriteClips} onSpriteMove={(id, x, y) => editTrack(() => setClipTransform(draft, previewSelection?.targets.get(id) ?? id, { x, y }))}
                />
              </main>}
              inspector={<aside className="template-workspace-inspector relative h-full min-w-0 overflow-y-auto">
                <div role="tablist" aria-label="模板设置分类" className="sticky top-0 z-10 border-b border-line bg-card px-3 py-2">
                  <div className="grid w-full grid-cols-2 gap-1 rounded-full bg-raised p-1">
                    {([["objects", "画面对象"], ["layout", "画面布局"]] as const).map(([page, label]) => <button key={page} type="button" role="tab" id={`${inspectorId}-${page}`} aria-controls={`${inspectorId}-panel-${page}`} aria-selected={inspectorPage === page} onClick={() => setInspectorPage(page)} className="flex h-7 w-full items-center justify-center rounded-full px-2 text-xs font-medium text-fg-muted transition-colors hover:text-fg data-[selected=true]:bg-brand-soft data-[selected=true]:text-brand-soft-fg" data-selected={inspectorPage === page}>{label}</button>)}
                  </div>
                </div>
                <div role="tabpanel" id={`${inspectorId}-panel-objects`} aria-labelledby={`${inspectorId}-objects`} hidden={inspectorPage !== "objects"}>
                <AppliedEffects draft={visibleDraft!} catalog={catalog} sprites={spriteCatalog.assets} resolved={preview.timeline} selected={selectedText?.id ?? target} onSelect={selectTarget} />
                <SpriteClips clips={(timedClips ?? []).filter((clip) => !boundText(draft.tracks, clip))} catalog={spriteCatalog} duration={preview.timeline?.duration} hidden={hiddenClips} selected={selectedClip?.id ?? null} onSelect={selectTarget} />
                {target === FRAME_MASK_OBJECT_ID && draft.frame_mask && <FrameMaskPanel key={current?.template_id ?? "new"} mask={draft.frame_mask} onUploadingChange={setMaskUploading}
                  onChange={(frame_mask) => editTrack(() => ({ ...draft, frame_mask }))}
                  onRemove={() => removeObject(FRAME_MASK_OBJECT_ID)} onClose={() => setTarget(null)} />}
                {target === "avatar-mask" && draft.avatar_effects?.openingEnabled && <AvatarEffectsEditor value={draft.avatar_effects} onChange={(avatar_effects) => editTrack(() => ({ ...draft, avatar_effects }))} onClose={() => setTarget(null)}
                  onRemove={() => removeObject("avatar-mask")}>{avatarPreviewControls}</AvatarEffectsEditor>}
                {selectedClip && <SpriteClipInspector key={selectedClip.id} clip={selectedClip} tab={spriteTab} onTabChange={setSpriteTab} asset={spriteCatalog.assets?.find((item) => item.id === selectedClip.sprite_id)} duration={preview.timeline?.duration}
                  appearanceControls={bilingualControls} textTrack={clipText} textTracks={visibleDraft!.tracks} textResolved={preview.timeline?.tracks[clipText?.id ?? selectedClip.id]} onOpenRemotion={onOpenRemotion}
                  onSample={editClipText}
                  onConvert={(asset) => editTrack(() => {
                    // 从文字对象进入时选中的是原文字 ID。解除绑定后继续编辑同一个字效。
                    setTarget(selectedClip.id);
                    setSpriteTab("appearance");
                    const visible = spriteClips.find((clip) => clip.id === selectedClip.id);
                    const transform = visible ? spriteTransformAt(visible, playhead.current?.() ?? 0) : selectedClip.transform;
                    return { ...draft, clips: draft.clips.map((clip) => clip.id === selectedClip.id ? asBubble({ ...clip, transform }, asset, draft.tracks) : clip) };
                  })}
                  onEnglishSample={(value) => editClipText(value, true)}
                  onTextTiming={(timing) => editTrack(() => setTrackTiming(draft, clipText?.id ?? selectedClip.id, timing))}
                  onParameter={(key, value) => editTrack(() => setClipParameter(draft, selectedClip.id, key, value))}
                  onTransform={(patch) => editTrack(() => setClipTransform(draft, selectedClip.id, patch))}
                  onStart={(start) => editTrack(() => moveClip(draft, selectedClip.id, start))}
                  onBind={(binding) => editTrack(() => {
                    const next = bindClip(draft, selectedClip.id, binding, spriteCatalog.assets ?? []);
                    const text = boundText(next.tracks, next.clips.find((clip) => clip.id === selectedClip.id)!);
                    if (text && isTextTarget(text.target)) { setTextTarget(text.target); lastTextTrack.current = text.id; }
                    return next;
                  })}
                  onClose={() => setTarget(null)} />}
                {(target === "transitions" || selectedTrack?.target === "transition" || selectedClip?.transition_boundary !== undefined) && <TransitionInspector draft={draft} catalog={catalog} sprites={spriteCatalog.assets ?? []}
                  onChoose={(id, value) => editTrack(() => {
                    const existing = transitionItems(draft).find((item) => item.id === id);
                    let next = { ...draft, tracks: draft.tracks.filter((track) => track.id !== id), clips: draft.clips.filter((clip) => clip.id !== id) };
                    if (value.startsWith("sprite:")) {
                      const asset = spriteCatalog.assets?.find((item) => item.id === value.slice(7));
                      if (!asset) throw new Error("转场资产不存在");
                      next = addClip(next, asset, spriteCatalog.assets ?? []);
                      if (existing) next = { ...next, clips: next.clips.map((clip, index) => index === next.clips.length - 1 ? { ...clip, id: existing.id, transition_boundary: existing.transition_boundary } : clip) };
                    } else {
                      const asset = catalog.find((item) => item.id === value);
                      if (!asset) throw new Error("转场效果不存在");
                      const added = addTrack(next, asset, "transition", undefined, existing?.transition_boundary);
                      next = existing ? { ...added.draft, tracks: added.draft.tracks.map((track) => track.id === added.id ? { ...track, id: existing.id } : track) } : added.draft;
                    }
                    setTarget("transitions");
                    return next;
                  })}
                  onRemove={removeObject}
                  onDuration={(seconds) => editTrack(() => setTransitionDuration(draft, seconds))}
                  onMode={(mode) => { setTransitionRandom([Math.random(), Math.random()]); editTrack(() => ({ ...draft, transition_mode: mode })); }}
                  onEnabled={(enabled) => editTrack(() => ({ ...draft, transition_enabled: enabled }))}
                  onSelect={selectTarget} />}
                {selectedTrack && !selectedClip && selectedTrack.target !== "transition" && <TemplateInspector appearanceControls={bilingualControls} track={selectedTrack} draft={selectedDraft!} catalog={catalog} duration={previewLength} resolved={preview.timeline?.tracks[selectedTrack.id]} tab={inspectorTab} onTabChange={setInspectorTab} onTimingChange={(timing) => editTrack(() => setTrackTiming(draft, selectedTrack.id, timing))} onEffectChange={(next) => editTrack(() => updateTrack(draft, selectedTrack.id, next))} sprites={spriteCatalog.assets} onNeedSprites={spriteCatalog.peek} onBindSprite={(spriteId) => editTrack(() => {
                  const asset = spriteCatalog.assets?.find((item) => item.id === spriteId);
                  if (!asset) return draft;
                  const role = selectedTrack.target === "title" ? "title" : "subtitle";
                  // 绑定后右栏改由字效设置接管，用户随即在「外观与效果」里换字体。
                  const next = addClip(draft, asset, spriteCatalog.assets ?? [], role, selectedTrack.language);
                  setTarget(next.clips.at(-1)!.id);
                  setTextTarget(role);
                  lastTextTrack.current = selectedTrack.id;
                  return next;
                }, true)} onRemove={() => removeObject(selectedTrack.id)} onClose={() => setTarget(null)} />}
                </div>
                <div role="tabpanel" id={`${inspectorId}-panel-layout`} aria-labelledby={`${inspectorId}-layout`} hidden={inspectorPage !== "layout"}>
                <SplitScreenEditor disabled={formLocked} value={draft.split_screen} removeBackground={draft.avatar_effects?.removeBackground} onRemoveBackgroundChange={(removeBackground) => editTrack(() => ({ ...draft, avatar_effects: { ...defaultAvatarEffects(), ...draft.avatar_effects, removeBackground } }))} onChange={(split_screen) => editTrack(() => ({ ...draft, split_screen,
                  ...(split_screen.layout !== (draft.split_screen?.layout ?? "split") ? { avatar_effects: { ...defaultAvatarEffects(), ...draft.avatar_effects, removeBackground: split_screen.layout === "overlay" } } : {}),
                }))}>{draft.split_screen?.enabled && <>
                  {circleAvatar && <AvatarCircleControls value={draft.avatar_effects} onChange={(avatar_effects) => editTrack(() => ({ ...draft, avatar_effects }))} />}
                  {avatarPreviewControls}
                </>}</SplitScreenEditor>
                </div>
              </aside>}
            />
          </fieldset>
        </form>
      )}
      <Dialog open={!!assetError} onOpenChange={(open) => { if (!open) setAssetError(""); }}>
        <DialogContent>
          <DialogHeader className="flex-row items-start gap-3.5 pr-8 text-left">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-2xl bg-warning/15 text-warning" aria-hidden="true">
              <Icon name="danger-triangle" variant="duotone" className="size-5" />
            </span>
            <div className="min-w-0 space-y-1">
              <DialogTitle>无法添加特效</DialogTitle>
              <DialogDescription>{assetError}</DialogDescription>
            </div>
          </DialogHeader>
          <DialogFooter><Button type="button" className="rounded-full px-5" onClick={() => setAssetError("")}>知道了</Button></DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={!!action} onOpenChange={(open) => { if (!open && !busy && !loading) cancelOpening(); }}>
        <DialogContent showCloseButton={!busy && !loading}>
          <DialogHeader className="flex-row items-start gap-3.5 pr-8 text-left">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-2xl bg-warning/15 text-warning" aria-hidden="true">
              <Icon name="danger-triangle" variant="duotone" className="size-5" />
            </span>
            <div className="min-w-0 space-y-1">
              <DialogTitle>保存当前修改？</DialogTitle>
              <DialogDescription>切换前可以保存当前配置、放弃修改，或取消切换。</DialogDescription>
            </div>
          </DialogHeader>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" className="rounded-full px-5" disabled={busy || loading} onClick={cancelOpening}>取消</Button>
            <Button type="button" variant="outline" className="rounded-full px-5" disabled={busy || loading} onClick={() => { setOpenRequest(action); setAttempt((value) => value + 1); }}>放弃修改</Button>
            <Button type="button" className="rounded-full px-5" disabled={busy || loading || maskUploading} onClick={() => { if (action) void persist(action); }}>保存并切换</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
