/** 端侧透明叠加与分镜排序工作区：自由配置分镜口播与时长、本地镜头排序、渲染 3 Mbps VP9+Alpha WebM 并自动上传 ZOS 批量提交云端 IMS 合成。 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Player } from "@remotion/player";
import {
  canRenderMediaOnWeb,
  renderMediaOnWeb,
  type CanRenderMediaOnWebResult,
  type RenderMediaOnWebProgress,
  type WebRendererHardwareAcceleration,
} from "@remotion/web-renderer";
import { CheckCircle2, Cloud, CloudUpload, Download, Film, Loader2, RefreshCw, Send, Square, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiBase } from "@/lib/api-base";
import {
  createComposition,
  getComposition,
  uploadClientOverlay,
  type CompositionTask,
} from "@/features/video_composition/api";
import {
  CloudTemplateStage,
  applyRequestedText,
  fetchCloudTemplateList,
  loadCloudTemplateBundle,
  type CloudTemplateStageProps,
  type CloudTemplateSummary,
  type LoadedCloudTemplate,
} from "./cloudSpriteLoader";
import {
  BITRATE_PRESETS,
  DEFAULT_OVERLAY_BITRATE,
  DURATION_PRESETS,
  HW_MODES,
  OUTPUT_FORMATS,
  RESOLUTION_PRESETS,
  buildOverlayCompositionPayload,
  buildWebRenderOptions,
  type OutputFormatPreset,
} from "./overlayConfig";
import { loadOverlayState, saveOverlayState } from "./overlayState";
import { buildSubtitleCues, type ShotAsset, type StoryboardShot } from "./shotArrange";
import { StoryboardPanel, type RawAssetGroup } from "./StoryboardPanel";

interface RenderSummary {
  blob: Blob;
  url: string;
  sizeBytes: number;
  elapsedMs: number;
  frames: number;
  codec: string;
  bitrateBps: number;
  mimeType: string;
  filename: string;
  transparent: boolean;
  signature: string;
}

interface BatchJobItem {
  id: string;
  label: string;
  requestId: string;
  materials: ShotAsset[];
  taskId: string | null;
  status: "pending" | "submitting" | "queued" | "processing" | "succeeded" | "failed" | "error";
  stage: string;
  videoUrl: string | null;
  error: string | null;
}

/** 透明底纹样式：用于区分真实透明通道与黑色画面。 */
const CHECKERBOARD_STYLE = {
  backgroundColor: "#25252b",
  backgroundImage: "conic-gradient(#35353d 25%, transparent 0 50%, #35353d 0 75%, transparent 0)",
  backgroundSize: "24px 24px",
};

const BATCH_CONCURRENCY = 3;

/** 合并任务状态：防止迟到的非终态响应回退同一任务的已完成/已失败状态。 */
export function mergeTaskStatus(previous: CompositionTask | null, next: CompositionTask): CompositionTask {
  if (
    previous &&
    previous.taskId === next.taskId &&
    (previous.status === "succeeded" || previous.status === "failed") &&
    next.status !== "succeeded" &&
    next.status !== "failed"
  ) {
    return previous;
  }
  return next;
}

/** 端侧透明叠加工作区：支持分镜口播时长与镜头排序、端侧高码率渲染、自动上传 ZOS 及复用 overlayUrl 批量提交云端 IMS。 */
export function ClientOverlayWorkspace() {
  const overlayUrlId = useId();
  const materialUrlId = useId();
  const audioUrlId = useId();
  const titleId = useId();
  const subtitleId = useId();

  const serviceBase = apiBase();
  const [loadingCloud, setLoadingCloud] = useState(false);
  const [cloudError, setCloudError] = useState("");
  const [templates, setTemplates] = useState<CloudTemplateSummary[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const [loadedTemplate, setLoadedTemplate] = useState<LoadedCloudTemplate | null>(null);
  const [loopToFill, setLoopToFill] = useState(false);
  const [useCloudResolution, setUseCloudResolution] = useState(true);

  // 分镜排序模式（默认关闭以保持单字幕快速调试兼容，点击顶部按钮可展开分镜与批量排序面板）。
  const [useStoryboard, setUseStoryboard] = useState(false);
  const [shots, setShots] = useState<StoryboardShot[]>([
    { id: "shot-1", text: "", seconds: "2", match: { group: 0 } },
    { id: "shot-2", text: "", seconds: "3", match: { group: 1 } },
  ]);
  const [rawGroups, setRawGroups] = useState<RawAssetGroup[]>([
    { id: "grp-1", name: "镜头组 1", urlsText: "" },
    { id: "grp-2", name: "镜头组 2", urlsText: "" },
  ]);
  const [selectedPlans, setSelectedPlans] = useState<ShotAsset[][]>([]);

  const [formatId, setFormatId] = useState<OutputFormatPreset["id"]>("webm-vp9");
  const [resolutionId, setResolutionId] = useState(RESOLUTION_PRESETS[0].id);
  const [manualSeconds, setManualSeconds] = useState<number>(5);
  const [bitrateBps, setBitrateBps] = useState<number>(DEFAULT_OVERLAY_BITRATE);
  const [hwAccel, setHwAccel] = useState<WebRendererHardwareAcceleration>("no-preference");
  const [autoUpload, setAutoUpload] = useState(true);

  const [checking, setChecking] = useState(false);
  const [capability, setCapability] = useState<CanRenderMediaOnWebResult | null>(null);
  const [checkError, setCheckError] = useState("");

  const [rendering, setRendering] = useState(false);
  const [progress, setProgress] = useState<RenderMediaOnWebProgress | null>(null);
  const [renderError, setRenderError] = useState("");
  const [summary, setSummary] = useState<RenderSummary | null>(null);
  const [uploadingOverlay, setUploadingOverlay] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [uploadedSignature, setUploadedSignature] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);

  const [overlayUrl, setOverlayUrl] = useState("");
  const [materialUrl, setMaterialUrl] = useState("");
  const [materialType, setMaterialType] = useState<"video" | "image">("video");
  const [audioUrl, setAudioUrl] = useState("");
  const [compositionTitle, setCompositionTitle] = useState("");
  const [overlaySubtitle, setOverlaySubtitle] = useState("");
  const [submittingIms, setSubmittingIms] = useState(false);
  const [imsError, setImsError] = useState("");
  const [imsTask, setImsTask] = useState<CompositionTask | null>(() => loadOverlayState(serviceBase).activeTask);
  const [batchJobs, setBatchJobs] = useState<BatchJobItem[]>([]);
  const [submittingBatch, setSubmittingBatch] = useState(false);

  const outputUrlRef = useRef("");
  const abortRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const batchPollTimerRef = useRef<number | null>(null);
  const templateLoadSeqRef = useRef(0);
  const capabilitySeqRef = useRef(0);
  const uploadSeqRef = useRef(0);
  const batchSeqRef = useRef(0);
  const restoredState = useMemo(() => loadOverlayState(serviceBase), [serviceBase]);
  const pendingRequestIdRef = useRef<string | null>(restoredState.pendingRequestId);
  const pendingSignatureRef = useRef<string | null>(restoredState.pendingSignature);
  const activeTaskIdRef = useRef<string | null>(restoredState.activeTask?.taskId ?? null);
  const pollSeqRef = useRef(0);

  const outputFormat = useMemo(
    () => OUTPUT_FORMATS.find((item) => item.id === formatId) ?? OUTPUT_FORMATS[0],
    [formatId],
  );
  const resolution = useMemo(
    () => RESOLUTION_PRESETS.find((item) => item.id === resolutionId) ?? RESOLUTION_PRESETS[0],
    [resolutionId],
  );
  const storyboardPlan = useMemo(() => {
    try {
      return { ...buildSubtitleCues(shots), error: "" };
    } catch (error) {
      return { cues: [], totalSeconds: manualSeconds, fullCopy: "", error: error instanceof Error ? error.message : String(error) };
    }
  }, [shots, manualSeconds]);

  const seconds = useStoryboard ? storyboardPlan.totalSeconds : manualSeconds;
  const templateMatchesSelection =
    loadedTemplate !== null && loadedTemplate.templateId === selectedTemplateId;
  const compositionWidth = templateMatchesSelection && useCloudResolution ? loadedTemplate.width : resolution.width;
  const compositionHeight = templateMatchesSelection && useCloudResolution ? loadedTemplate.height : resolution.height;
  const fps = templateMatchesSelection ? loadedTemplate.fps : 30;
  const durationInFrames = Math.max(1, Math.round(seconds * fps));

  /** 当前渲染输入指纹：用于判断已导出产物及自动上传的 overlayUrl 是否仍匹配当前配置。 */
  const renderSignature = useMemo(
    () =>
      JSON.stringify([
        selectedTemplateId,
        compositionTitle.trim(),
        useStoryboard ? storyboardPlan.cues : overlaySubtitle.trim(),
        compositionWidth,
        compositionHeight,
        seconds,
        formatId,
        bitrateBps,
        loopToFill,
      ]),
    [
      selectedTemplateId,
      compositionTitle,
      useStoryboard,
      storyboardPlan.cues,
      overlaySubtitle,
      compositionWidth,
      compositionHeight,
      seconds,
      formatId,
      bitrateBps,
      loopToFill,
    ],
  );
  const submissionSignature = useMemo(
    () =>
      JSON.stringify([
        selectedTemplateId,
        overlayUrl.trim(),
        materialUrl.trim(),
        materialType,
        audioUrl.trim(),
        seconds,
        compositionTitle.trim(),
      ]),
    [selectedTemplateId, overlayUrl, materialUrl, materialType, audioUrl, seconds, compositionTitle],
  );
  const summaryStale = summary !== null && summary.signature !== renderSignature;
  const uploadedStale = uploadedSignature !== null && uploadedSignature !== renderSignature;

  // 将用户输入的标题、单段字幕或分镜时间轴字幕实时替换到 Sprite 参数副本中。
  const effectiveTracks = useMemo(
    () =>
      templateMatchesSelection
        ? loadedTemplate.tracks.map((track) =>
            applyRequestedText(track, {
              title: compositionTitle,
              ...(useStoryboard && storyboardPlan.cues.length > 0
                ? { subtitleCues: storyboardPlan.cues }
                : { subtitle: overlaySubtitle }),
            }),
          )
        : [],
    [templateMatchesSelection, loadedTemplate, compositionTitle, useStoryboard, storyboardPlan.cues, overlaySubtitle],
  );

  const stageProps = useMemo<CloudTemplateStageProps>(
    () => ({
      tracks: effectiveTracks,
      loopToFill,
      transparentBg: outputFormat.transparent,
    }),
    [effectiveTracks, loopToFill, outputFormat.transparent],
  );

  /** 追加带时间戳的诊断日志，便于真机或桌面端排查编码、上传与批量提交流程。 */
  function appendLog(line: string) {
    const stamp = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    setLogs((prev) => [`[${stamp}] ${line}`, ...prev].slice(0, 80));
  }

  /** 拉取当前服务上的云端模板列表。 */
  async function loadTemplates() {
    setLoadingCloud(true);
    setCloudError("");
    try {
      const list = await fetchCloudTemplateList(serviceBase);
      setTemplates(list);
      appendLog(`拉取云端模板成功: 共 ${list.length} 个`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setCloudError(msg);
      appendLog(`拉取云端模板失败: ${msg}`);
    } finally {
      setLoadingCloud(false);
    }
  }

  /** 切换模板时立即中止未完成渲染、清空旧模板与旧叠加地址，按请求序号忽略过期响应。 */
  async function handleSelectTemplate(templateId: string) {
    abortRef.current?.abort();
    const seq = ++templateLoadSeqRef.current;
    uploadSeqRef.current += 1;
    setSelectedTemplateId(templateId);
    setLoadedTemplate(null);
    setSummary(null);
    setOverlayUrl("");
    setUploadedSignature(null);
    setRenderError("");
    setUploadError("");
    setCloudError("");
    if (!templateId) {
      setLoadingCloud(false);
      return;
    }
    setLoadingCloud(true);
    try {
      const bundle = await loadCloudTemplateBundle(serviceBase, templateId, appendLog);
      if (seq !== templateLoadSeqRef.current) return;
      setLoadedTemplate(bundle);
      appendLog(`云端模板「${bundle.name}」就绪: ${bundle.tracks.length} 条 Remotion 轨 (${bundle.width}×${bundle.height} @ ${bundle.fps}fps)`);
    } catch (error) {
      if (seq !== templateLoadSeqRef.current) return;
      const msg = error instanceof Error ? error.message : String(error);
      setCloudError(msg);
      setLoadedTemplate(null);
      appendLog(`加载云端模板失败: ${msg}`);
    } finally {
      if (seq === templateLoadSeqRef.current) setLoadingCloud(false);
    }
  }

  /** 检测当前设备在指定格式、分辨率与数值码率下的端侧可编码能力，丢弃已过期的检测响应。 */
  async function runCapabilityCheck() {
    const seq = ++capabilitySeqRef.current;
    setChecking(true);
    setCapability(null);
    setCheckError("");
    try {
      const options = buildWebRenderOptions({
        format: outputFormat,
        width: compositionWidth,
        height: compositionHeight,
        bitrateBps,
        hardwareAcceleration: hwAccel,
      });
      const result = await canRenderMediaOnWeb(options);
      if (seq !== capabilitySeqRef.current) return;
      setCapability(result);
      appendLog(
        `能力检测 (${outputFormat.id}, ${compositionWidth}×${compositionHeight}, ${(bitrateBps / 1_000_000).toFixed(1)}Mbps): canRender=${result.canRender}, codec=${result.resolvedVideoCodec ?? "none"}`,
      );
    } catch (error) {
      if (seq !== capabilitySeqRef.current) return;
      const msg = error instanceof Error ? error.message : String(error);
      setCheckError(msg);
      appendLog(`能力检测异常: ${msg}`);
    } finally {
      if (seq === capabilitySeqRef.current) setChecking(false);
    }
  }

  /** 将已导出的透明 WebM 上传到服务端无损重封装并发布至 ZOS，自动填入 overlayUrl。 */
  async function handleUploadOverlay(target: RenderSummary | null = summary) {
    if (!target || uploadingOverlay) return;
    if (!target.transparent) {
      setUploadError("仅透明 WebM (VP9/VP8+Alpha) 可上传为云端叠加层");
      return;
    }
    const seq = ++uploadSeqRef.current;
    setUploadingOverlay(true);
    setUploadError("");
    appendLog(`开始上传透明叠加层至 ZOS (${(target.sizeBytes / 1024).toFixed(1)} KB)...`);
    try {
      const uploaded = await uploadClientOverlay(target.blob, target.filename, serviceBase);
      if (seq !== uploadSeqRef.current) return;
      setOverlayUrl(uploaded.overlayUrl);
      setUploadedSignature(target.signature);
      appendLog(
        `透明层${uploaded.reused ? "命中 ZOS 去重复用" : "上传并无损重封装成功"}: ${uploaded.overlayUrl} (${uploaded.width}×${uploaded.height}, ${uploaded.duration}s)`,
      );
    } catch (error) {
      if (seq !== uploadSeqRef.current) return;
      const msg = error instanceof Error ? error.message : String(error);
      setUploadError(msg);
      appendLog(`透明层上传失败: ${msg}`);
    } finally {
      if (seq === uploadSeqRef.current) setUploadingOverlay(false);
    }
  }

  /** 使用 @remotion/web-renderer 在端侧编码透明 WebM，可选渲染完成后自动上传 ZOS。 */
  async function handleRender() {
    if (rendering || !templateMatchesSelection || !loadedTemplate) return;
    if (useStoryboard && storyboardPlan.error) {
      setRenderError(storyboardPlan.error);
      return;
    }
    const renderTemplateId = loadedTemplate.templateId;
    const capturedSignature = renderSignature;
    setRendering(true);
    setRenderError("");
    setUploadError("");
    setProgress(null);
    const controller = new AbortController();
    abortRef.current = controller;
    const startedAt = performance.now();
    const renderOptions = buildWebRenderOptions({
      format: outputFormat,
      width: compositionWidth,
      height: compositionHeight,
      bitrateBps,
      hardwareAcceleration: hwAccel,
    });
    appendLog(
      `开始端侧合成「${loadedTemplate.name}」: ${outputFormat.id}, ${compositionWidth}×${compositionHeight}, ${durationInFrames}帧 (${seconds}s), ${(bitrateBps / 1_000_000).toFixed(1)}Mbps`,
    );

    let finishedSummary: RenderSummary | null = null;
    try {
      const { getBlob } = await renderMediaOnWeb({
        composition: {
          component: CloudTemplateStage,
          id: `client-overlay-${renderTemplateId.slice(0, 8)}`,
          width: compositionWidth,
          height: compositionHeight,
          fps,
          durationInFrames,
          defaultProps: stageProps,
        },
        inputProps: stageProps,
        container: renderOptions.container,
        videoCodec: renderOptions.videoCodec,
        transparent: renderOptions.transparent,
        muted: renderOptions.muted,
        videoBitrate: renderOptions.videoBitrate,
        hardwareAcceleration: renderOptions.hardwareAcceleration,
        outputTarget: renderOptions.outputTarget,
        signal: controller.signal,
        onProgress: (p) => {
          if (!controller.signal.aborted) setProgress(p);
        },
      });
      if (controller.signal.aborted) return;
      const blob = await getBlob();
      if (controller.signal.aborted) return;
      const elapsedMs = performance.now() - startedAt;
      if (outputUrlRef.current) URL.revokeObjectURL(outputUrlRef.current);
      const url = URL.createObjectURL(blob);
      outputUrlRef.current = url;
      const filename = `overlay-${renderTemplateId.slice(0, 8)}-${compositionWidth}x${compositionHeight}-${seconds}s.${outputFormat.ext}`;
      finishedSummary = {
        blob,
        url,
        sizeBytes: blob.size,
        elapsedMs,
        frames: durationInFrames,
        codec: outputFormat.videoCodec,
        bitrateBps,
        mimeType: outputFormat.mimeType,
        filename,
        transparent: outputFormat.transparent,
        signature: capturedSignature,
      };
      setSummary(finishedSummary);
      appendLog(
        `端侧合成完成: ${(blob.size / 1024).toFixed(1)} KB, 耗时 ${(elapsedMs / 1000).toFixed(2)}s (${(durationInFrames / (elapsedMs / 1000)).toFixed(1)} fps)`,
      );
    } catch (error) {
      if (controller.signal.aborted) return;
      const msg = error instanceof Error ? error.message : String(error);
      setRenderError(msg);
      appendLog(`端侧合成失败: ${msg}`);
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setRendering(false);
    }

    if (finishedSummary && finishedSummary.transparent && autoUpload) {
      await handleUploadOverlay(finishedSummary);
    }
  }

  /** 拉取指定单任务最新状态，按请求序号与任务 ID 过滤迟到响应，不覆盖已终态结果。 */
  async function refreshImsTask(targetTaskId = activeTaskIdRef.current): Promise<"terminal" | "active" | "missing" | "error"> {
    if (!targetTaskId) return "terminal";
    const seq = ++pollSeqRef.current;
    try {
      const next = await getComposition(targetTaskId, undefined, serviceBase);
      if (seq !== pollSeqRef.current || activeTaskIdRef.current !== targetTaskId) return "active";
      setImsError("");
      let finalStatus = next.status;
      setImsTask((prev) => {
        const merged = mergeTaskStatus(prev, next);
        finalStatus = merged.status;
        saveOverlayState(serviceBase, {
          pendingRequestId: pendingRequestIdRef.current,
          pendingSignature: pendingSignatureRef.current,
          activeTask: merged,
        });
        return merged;
      });
      appendLog(`IMS 任务 ${next.taskId.slice(0, 8)} 状态: ${finalStatus} / ${next.stage}`);
      return finalStatus === "succeeded" || finalStatus === "failed" ? "terminal" : "active";
    } catch (error) {
      if (seq !== pollSeqRef.current || activeTaskIdRef.current !== targetTaskId) return "error";
      const status = (error as { status?: number })?.status;
      setImsError(error instanceof Error ? error.message : String(error));
      return status === 404 ? "missing" : "error";
    }
  }

  /** 提交单条携带稳定幂等键 requestId 与 overlayUrl 的云端 IMS 任务。 */
  async function handleSubmitIms() {
    setImsError("");
    setSubmittingIms(true);
    try {
      const canReusePending =
        pendingRequestIdRef.current !== null && pendingSignatureRef.current === submissionSignature;
      const requestId = canReusePending ? pendingRequestIdRef.current! : crypto.randomUUID();
      pendingRequestIdRef.current = requestId;
      pendingSignatureRef.current = submissionSignature;
      saveOverlayState(serviceBase, {
        pendingRequestId: requestId,
        pendingSignature: submissionSignature,
        activeTask: imsTask,
      });
      const payload = buildOverlayCompositionPayload({
        requestId,
        styleId: selectedTemplateId,
        overlayUrl,
        materialUrl,
        materialType,
        audioUrl,
        copy: useStoryboard ? storyboardPlan.fullCopy : overlaySubtitle,
        durationSeconds: seconds,
        title: compositionTitle,
      });
      const taskId = await createComposition(payload, serviceBase);
      pendingRequestIdRef.current = null;
      pendingSignatureRef.current = null;
      activeTaskIdRef.current = taskId;
      const now = new Date().toISOString();
      const queuedTask: CompositionTask = {
        taskId,
        status: "queued",
        stage: "queued",
        result: null,
        error: null,
        createdAt: now,
        updatedAt: now,
      };
      setImsTask(queuedTask);
      saveOverlayState(serviceBase, {
        pendingRequestId: null,
        pendingSignature: null,
        activeTask: queuedTask,
      });
      appendLog(`已提交端云协同 IMS 任务: ${taskId}`);
      await refreshImsTask(taskId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setImsError(msg);
      appendLog(`提交 IMS 任务失败: ${msg}`);
    } finally {
      setSubmittingIms(false);
    }
  }

  /** 批量并发（上限 3）提交已选排序方案，全部复用同一份 overlayUrl 与可选 audioUrl。 */
  async function handleSubmitBatch() {
    if (submittingBatch || selectedPlans.length === 0) return;
    setImsError("");
    if (!selectedTemplateId) {
      setImsError("请先选择一个云端模板");
      return;
    }
    if (!overlayUrl.trim()) {
      setImsError("请先渲染并上传透明叠加层获取 overlayUrl");
      return;
    }
    const batchSeq = ++batchSeqRef.current;
    setSubmittingBatch(true);
    const items: BatchJobItem[] = selectedPlans.map((plan, index) => ({
      id: `${batchSeq}-${index}`,
      label: `方案 ${index + 1} (${plan.map((item) => item.label).join(" → ")})`,
      requestId: crypto.randomUUID(),
      materials: plan,
      taskId: null,
      status: "pending",
      stage: "pending",
      videoUrl: null,
      error: null,
    }));
    setBatchJobs(items);
    appendLog(`开始批量提交 ${items.length} 套镜头排序方案（共用同一 overlayUrl，并发上限 ${BATCH_CONCURRENCY}）`);

    let cursor = 0;
    async function worker() {
      while (cursor < items.length) {
        if (batchSeq !== batchSeqRef.current) return;
        const current = items[cursor++];
        setBatchJobs((prev) =>
          prev.map((row) => (row.id === current.id ? { ...row, status: "submitting", stage: "submitting" } : row)),
        );
        try {
          const payload = buildOverlayCompositionPayload({
            requestId: current.requestId,
            styleId: selectedTemplateId,
            overlayUrl,
            materials: current.materials.map((asset) => ({ fileUrl: asset.url, type: asset.type })),
            audioUrl,
            copy: storyboardPlan.fullCopy,
            durationSeconds: seconds,
            title: compositionTitle,
          });
          const taskId = await createComposition(payload, serviceBase);
          if (batchSeq !== batchSeqRef.current) return;
          setBatchJobs((prev) =>
            prev.map((row) => (row.id === current.id ? { ...row, taskId, status: "queued", stage: "queued" } : row)),
          );
          appendLog(`${current.label} 已受理: ${taskId}`);
        } catch (error) {
          if (batchSeq !== batchSeqRef.current) return;
          const msg = error instanceof Error ? error.message : String(error);
          setBatchJobs((prev) =>
            prev.map((row) => (row.id === current.id ? { ...row, status: "error", stage: "failed", error: msg } : row)),
          );
          appendLog(`${current.label} 提交失败: ${msg}`);
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, items.length) }, () => worker()));
    if (batchSeq === batchSeqRef.current) setSubmittingBatch(false);
  }

  /** 刷新批量列表中所有未达终态的 IMS 任务。 */
  async function refreshBatchJobs(targets: BatchJobItem[]) {
    const batchSeq = batchSeqRef.current;
    const active = targets.filter((row) => row.taskId && (row.status === "queued" || row.status === "processing"));
    await Promise.all(
      active.map(async (row) => {
        try {
          const next = await getComposition(row.taskId!, undefined, serviceBase);
          if (batchSeq !== batchSeqRef.current) return;
          setBatchJobs((prev) =>
            prev.map((item) => {
              if (item.id !== row.id) return item;
              if (item.status === "succeeded" || item.status === "failed") return item;
              return {
                ...item,
                status: next.status,
                stage: next.stage,
                videoUrl: next.result?.videoUrl ?? item.videoUrl,
                error: next.error ? `${next.error.code}: ${next.error.message}` : null,
              };
            }),
          );
        } catch {
          // 单条轮询瞬态失败等待下个周期继续查询。
        }
      }),
    );
  }

  // 服务地址变化时按新服务恢复持久化的幂等键与活跃任务。
  useEffect(() => {
    const saved = loadOverlayState(serviceBase);
    pendingRequestIdRef.current = saved.pendingRequestId;
    pendingSignatureRef.current = saved.pendingSignature;
    activeTaskIdRef.current = saved.activeTask?.taskId ?? null;
    setImsTask(saved.activeTask);
  }, [serviceBase]);

  // 提交输入变化时清除旧的待确认幂等键，避免改参后复用旧 requestId。
  useEffect(() => {
    if (pendingSignatureRef.current && pendingSignatureRef.current !== submissionSignature) {
      pendingRequestIdRef.current = null;
      pendingSignatureRef.current = null;
      saveOverlayState(serviceBase, {
        pendingRequestId: null,
        pendingSignature: null,
        activeTask: imsTask,
      });
    }
  }, [submissionSignature, serviceBase, imsTask]);

  useEffect(() => {
    void loadTemplates();
  }, [serviceBase]);

  useEffect(() => {
    void runCapabilityCheck();
  }, [outputFormat.id, compositionWidth, compositionHeight, bitrateBps, hwAccel]);

  // 单任务未达终态时持续轮询。
  const pollingTaskId = imsTask && imsTask.status !== "succeeded" && imsTask.status !== "failed" ? imsTask.taskId : null;
  useEffect(() => {
    if (!pollingTaskId) return;
    let disposed = false;
    function schedule() {
      pollTimerRef.current = window.setTimeout(async () => {
        if (disposed) return;
        const outcome = await refreshImsTask(pollingTaskId!);
        if (!disposed && (outcome === "active" || outcome === "error")) {
          schedule();
        }
      }, 5000);
    }
    schedule();
    return () => {
      disposed = true;
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [pollingTaskId, serviceBase]);

  // 批量任务中存在活跃任务时每 5 秒轮询进度。
  const hasActiveBatch = batchJobs.some((row) => row.taskId && (row.status === "queued" || row.status === "processing"));
  useEffect(() => {
    if (!hasActiveBatch) return;
    batchPollTimerRef.current = window.setTimeout(() => {
      void refreshBatchJobs(batchJobs);
    }, 5000);
    return () => {
      if (batchPollTimerRef.current !== null) {
        window.clearTimeout(batchPollTimerRef.current);
        batchPollTimerRef.current = null;
      }
    };
  }, [hasActiveBatch, batchJobs, serviceBase]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current);
      if (batchPollTimerRef.current !== null) window.clearTimeout(batchPollTimerRef.current);
      if (outputUrlRef.current) URL.revokeObjectURL(outputUrlRef.current);
    };
  }, []);

  const progressRatio = progress
    ? Math.min(1, (progress.renderedFrames + progress.encodedFrames) / Math.max(1, durationInFrames * 2))
    : 0;

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-5 p-4 sm:p-6">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-4">
        <div>
          <h1 className="font-serif text-lg font-medium text-fg">端侧透明叠加与云端协同合成</h1>
          <p className="mt-1 text-xs text-fg-muted">
            端侧本地完成镜头排序与 3 Mbps VP9+Alpha 透明字效渲染，自动上传 ZOS 后由同一份 overlayUrl 批量提交阿里云 IMS 合成。
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            type="button"
            variant={useStoryboard ? "default" : "outline"}
            size="sm"
            onClick={() => setUseStoryboard((v) => !v)}
            disabled={rendering}
          >
            {useStoryboard ? "分镜排序模式：开启" : "开启分镜排序模式"}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => void loadTemplates()} disabled={loadingCloud}>
            {loadingCloud ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
            刷新模板
          </Button>
        </div>
      </header>

      <section className="grid gap-4 rounded-lg border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-medium text-fg">
            <Cloud className="size-4" />
            1. 选择云端模板（当前服务：{serviceBase}）
          </div>
          {templateMatchesSelection ? (
            <span className="text-xs text-fg-muted">
              已加载「{loadedTemplate.name}」· {loadedTemplate.tracks.length} 条 Remotion 轨
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          {templates.map((item) => (
            <Button
              key={item.templateId}
              type="button"
              size="sm"
              variant={selectedTemplateId === item.templateId ? "default" : "outline"}
              onClick={() => void handleSelectTemplate(item.templateId)}
              disabled={loadingCloud || rendering}
            >
              {item.name}
            </Button>
          ))}
          {!loadingCloud && templates.length === 0 ? (
            <span className="text-xs text-fg-muted">当前服务暂无模板，请在设置中确认服务地址后刷新。</span>
          ) : null}
        </div>
        {cloudError ? <p className="text-xs text-destructive">{cloudError}</p> : null}

        <div className="grid gap-3 pt-1 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={titleId} className="text-xs text-fg-muted">标题文案（注入标题字效；留空使用模板默认文案）</Label>
            <Input
              id={titleId}
              placeholder="输入本次合成的标题内容"
              value={compositionTitle}
              onChange={(e) => setCompositionTitle(e.target.value)}
              disabled={rendering}
            />
          </div>
          {!useStoryboard ? (
            <div className="space-y-1">
              <Label htmlFor={subtitleId} className="text-xs text-fg-muted">字幕文案（注入字幕字效；留空使用模板默认文案）</Label>
              <Input
                id={subtitleId}
                placeholder="输入本次端侧叠加的字幕内容"
                value={overlaySubtitle}
                onChange={(e) => setOverlaySubtitle(e.target.value)}
                disabled={rendering}
              />
            </div>
          ) : (
            <div className="flex items-end text-xs text-fg-muted">
              当前由下方分镜列表的各镜口播与秒数动态驱动端侧字幕（总长 {seconds.toFixed(1)}s）。
            </div>
          )}
        </div>

        <div className="grid gap-3 pt-2 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-1.5">
            <Label className="text-xs text-fg-muted">输出格式</Label>
            <div className="flex flex-wrap gap-1.5">
              {OUTPUT_FORMATS.map((item) => (
                <Button
                  key={item.id}
                  type="button"
                  size="sm"
                  variant={formatId === item.id ? "default" : "outline"}
                  onClick={() => setFormatId(item.id)}
                  disabled={rendering}
                >
                  {item.label}
                </Button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs text-fg-muted">编码码率</Label>
            <div className="flex flex-wrap gap-1.5">
              {BITRATE_PRESETS.map((item) => (
                <Button
                  key={item.bps}
                  type="button"
                  size="sm"
                  variant={bitrateBps === item.bps ? "default" : "outline"}
                  onClick={() => setBitrateBps(item.bps)}
                  disabled={rendering}
                >
                  {item.label}
                </Button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs text-fg-muted">时长{useStoryboard ? "（由分镜累加决定）" : ""}</Label>
            {useStoryboard ? (
              <p className="text-xs font-medium text-fg">{seconds.toFixed(1)} 秒（{shots.length} 镜）</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {DURATION_PRESETS.map((item) => (
                  <Button
                    key={item.value}
                    type="button"
                    size="sm"
                    variant={manualSeconds === item.value ? "default" : "outline"}
                    onClick={() => setManualSeconds(item.value)}
                    disabled={rendering}
                  >
                    {item.label}
                  </Button>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs text-fg-muted">分辨率、硬件加速与上传</Label>
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={useCloudResolution ? "default" : "outline"}
                onClick={() => setUseCloudResolution((v) => !v)}
                disabled={rendering}
              >
                {useCloudResolution ? "跟随模板画布" : "自定义分辨率"}
              </Button>
              {!useCloudResolution
                ? RESOLUTION_PRESETS.map((item) => (
                    <Button
                      key={item.id}
                      type="button"
                      size="sm"
                      variant={resolutionId === item.id ? "default" : "outline"}
                      onClick={() => setResolutionId(item.id)}
                      disabled={rendering}
                    >
                      {item.label}
                    </Button>
                  ))
                : null}
              {HW_MODES.map((item) => (
                <Button
                  key={item.value}
                  type="button"
                  size="sm"
                  variant={hwAccel === item.value ? "default" : "outline"}
                  onClick={() => setHwAccel(item.value)}
                  disabled={rendering}
                >
                  {item.label}
                </Button>
              ))}
              <Button
                type="button"
                size="sm"
                variant={loopToFill ? "default" : "outline"}
                onClick={() => setLoopToFill((v) => !v)}
                disabled={rendering}
              >
                {loopToFill ? "区间内循环动画" : "按原轨道时序"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={autoUpload ? "default" : "outline"}
                onClick={() => setAutoUpload((v) => !v)}
                disabled={rendering}
              >
                {autoUpload ? "渲染后自动上传 ZOS" : "仅本地导出"}
              </Button>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-xs">
          <div className="flex items-center gap-2">
            {checking ? (
              <Loader2 className="size-4 animate-spin text-fg-muted" />
            ) : capability?.canRender ? (
              <CheckCircle2 className="size-4 text-emerald-500" />
            ) : (
              <XCircle className="size-4 text-destructive" />
            )}
            <span className="text-fg-muted">
              {capability
                ? `可编码: ${capability.canRender ? "是" : "否"} · codec=${capability.resolvedVideoCodec ?? "none"} · ${compositionWidth}×${compositionHeight} · ${(bitrateBps / 1_000_000).toFixed(1)} Mbps`
                : checkError || "等待检测编码能力"}
            </span>
          </div>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              onClick={() => void handleRender()}
              disabled={rendering || !templateMatchesSelection || checking || capability?.canRender !== true || (useStoryboard && Boolean(storyboardPlan.error))}
            >
              {rendering ? <Loader2 className="size-4 animate-spin" /> : <Film className="size-4" />}
              开始端侧渲染 {outputFormat.ext.toUpperCase()}
            </Button>
            {rendering ? (
              <Button type="button" size="sm" variant="destructive" onClick={() => abortRef.current?.abort()}>
                <Square className="size-4" />
                中止
              </Button>
            ) : null}
          </div>
        </div>

        {rendering && progress ? (
          <div className="space-y-1">
            <div className="flex justify-between text-xs text-fg-muted">
              <span>已渲染 {progress.renderedFrames} / {durationInFrames} 帧 · 已编码 {progress.encodedFrames} 帧</span>
              <span>{Math.round(progressRatio * 100)}%</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-primary transition-all" style={{ width: `${Math.round(progressRatio * 100)}%` }} />
            </div>
          </div>
        ) : null}
        {renderError ? <p className="text-xs text-destructive">{renderError}</p> : null}
        {uploadError ? <p className="text-xs text-destructive">{uploadError}</p> : null}
      </section>

      {useStoryboard ? (
        <StoryboardPanel
          shots={shots}
          onChangeShots={setShots}
          rawGroups={rawGroups}
          onChangeRawGroups={setRawGroups}
          selectedPlans={selectedPlans}
          onChangeSelectedPlans={setSelectedPlans}
          timingError={storyboardPlan.error}
          totalSeconds={seconds}
          disabled={rendering}
        />
      ) : null}

      <section className="grid gap-4 md:grid-cols-2">
        <div className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-4">
          <div className="text-sm font-medium text-fg">2A. 实时 DOM 预览（透明底纹）</div>
          <div
            className="mx-auto flex w-full max-w-[280px] items-center justify-center overflow-hidden rounded-md border border-line"
            style={{ ...(outputFormat.transparent ? CHECKERBOARD_STYLE : {}), aspectRatio: `${compositionWidth} / ${compositionHeight}` }}
          >
            {templateMatchesSelection ? (
              <Player
                component={CloudTemplateStage}
                inputProps={stageProps}
                durationInFrames={durationInFrames}
                compositionWidth={compositionWidth}
                compositionHeight={compositionHeight}
                fps={fps}
                controls
                loop
                style={{ width: "100%", height: "100%" }}
              />
            ) : (
              <span className="p-4 text-center text-xs text-fg-muted">请先在上方选择一个云端模板</span>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-fg">2B. 端侧合成输出</span>
            <div className="flex items-center gap-2">
              {summary && summary.transparent ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={uploadingOverlay}
                  onClick={() => void handleUploadOverlay(summary)}
                >
                  {uploadingOverlay ? <Loader2 className="size-3.5 animate-spin" /> : <CloudUpload className="size-3.5" />}
                  上传透明层至 ZOS
                </Button>
              ) : null}
              {summary ? (
                <a
                  href={summary.url}
                  download={summary.filename}
                  className="inline-flex items-center gap-1 text-xs text-primary underline"
                >
                  <Download className="size-3.5" />
                  下载 {outputFormat.ext}
                </a>
              ) : null}
            </div>
          </div>
          <div
            className="mx-auto flex w-full max-w-[280px] items-center justify-center overflow-hidden rounded-md border border-line"
            style={{ ...(summary?.transparent ? CHECKERBOARD_STYLE : {}), aspectRatio: `${compositionWidth} / ${compositionHeight}` }}
          >
            {summary ? (
              <video src={summary.url} controls loop playsInline className="h-full w-full object-contain" />
            ) : (
              <span className="p-4 text-center text-xs text-fg-muted">点击「开始端侧渲染」后在此播放透明叠加产物</span>
            )}
          </div>
          {summary ? (
            <div className="space-y-1 text-xs">
              <p className="text-fg-muted">
                {(summary.sizeBytes / 1024).toFixed(1)} KB · 耗时 {(summary.elapsedMs / 1000).toFixed(2)}s ·{" "}
                {(summary.frames / (summary.elapsedMs / 1000)).toFixed(1)} fps · 目标码率 {(summary.bitrateBps / 1_000_000).toFixed(1)} Mbps
              </p>
              {summaryStale ? (
                <p className="text-amber-500">
                  模板文案、分镜或渲染参数已变更，上方导出文件已过期；请重新点击「开始端侧渲染」并上传新文件后再提交。
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      <section className="grid gap-3 rounded-lg border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-medium text-fg">3. 提交云端 IMS 叠加合成（overlayUrl）</div>
          {uploadedSignature && !uploadedStale ? (
            <span className="text-xs text-emerald-500">已绑定本次渲染并自动上传的 ZOS overlayUrl</span>
          ) : uploadedStale ? (
            <span className="text-xs text-amber-500">当前 overlayUrl 对应旧文案/分镜，建议重新渲染上传</span>
          ) : null}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={overlayUrlId} className="text-xs text-fg-muted">透明叠加视频公网直链（overlayUrl，自动上传后自动填充）</Label>
            <Input
              id={overlayUrlId}
              placeholder="https://oss.joyfile.net/.../overlay.webm"
              value={overlayUrl}
              onChange={(e) => {
                setOverlayUrl(e.target.value);
                setUploadedSignature(null);
              }}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={audioUrlId} className="text-xs text-fg-muted">可选配音 HTTPS 直链（audioUrl，留空走无声模式）</Label>
            <Input
              id={audioUrlId}
              placeholder="https://oss.joyfile.net/.../voice.wav（可选）"
              value={audioUrl}
              onChange={(e) => setAudioUrl(e.target.value)}
            />
          </div>
          {!useStoryboard ? (
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={materialUrlId} className="text-xs text-fg-muted">底片素材公网直链（materials[0].fileUrl）</Label>
              <Input
                id={materialUrlId}
                placeholder="https://oss.joyfile.net/.../background.mp4"
                value={materialUrl}
                onChange={(e) => setMaterialUrl(e.target.value)}
              />
            </div>
          ) : null}
          <div className="flex flex-wrap items-end gap-2 sm:col-span-2">
            {!useStoryboard ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant={materialType === "video" ? "default" : "outline"}
                  onClick={() => setMaterialType("video")}
                >
                  视频底片
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={materialType === "image" ? "default" : "outline"}
                  onClick={() => setMaterialType("image")}
                >
                  图片底片（自动延长至成片时长）
                </Button>
                <Button type="button" size="sm" onClick={() => void handleSubmitIms()} disabled={submittingIms}>
                  {submittingIms ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
                  提交云端 IMS 叠加
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                onClick={() => void handleSubmitBatch()}
                disabled={submittingBatch || selectedPlans.length === 0}
              >
                {submittingBatch ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
                批量提交已选 {selectedPlans.length} 套方案至 IMS（复用同一 overlayUrl）
              </Button>
            )}
          </div>
        </div>
        {imsError ? <p className="text-xs text-destructive">{imsError}</p> : null}

        {imsTask && !useStoryboard ? (
          <div className="space-y-2 rounded-md border border-line bg-canvas p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-fg">
                任务 {imsTask.taskId} · {imsTask.status} / {imsTask.stage}
              </span>
              <Button type="button" size="sm" variant="outline" onClick={() => void refreshImsTask()}>
                查询进度
              </Button>
            </div>
            {imsTask.error ? (
              <p className="text-destructive">
                失败（{imsTask.error.code} / {imsTask.error.stage}）：{imsTask.error.message}
              </p>
            ) : null}
            {imsTask.result ? (
              <div className="space-y-2">
                <a href={imsTask.result.videoUrl} target="_blank" rel="noreferrer" className="block break-all text-primary underline">
                  {imsTask.result.videoUrl}
                </a>
                <video src={imsTask.result.videoUrl} controls playsInline className="max-h-72 rounded border border-line" />
              </div>
            ) : null}
          </div>
        ) : null}

        {batchJobs.length > 0 ? (
          <div className="space-y-2 rounded-md border border-line bg-canvas p-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-medium text-fg">批量 IMS 合成任务（共 {batchJobs.length} 条）</span>
              <Button type="button" size="sm" variant="outline" onClick={() => void refreshBatchJobs(batchJobs)}>
                刷新全部进度
              </Button>
            </div>
            {batchJobs.map((job) => (
              <div key={job.id} className="space-y-1 rounded border border-line p-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-fg">{job.label}</span>
                  <span className="font-mono text-fg-muted">
                    {job.taskId ? `${job.taskId.slice(0, 8)} · ` : ""}
                    {job.status} / {job.stage}
                  </span>
                </div>
                {job.error ? <p className="text-destructive">{job.error}</p> : null}
                {job.videoUrl ? (
                  <a href={job.videoUrl} target="_blank" rel="noreferrer" className="block break-all text-primary underline">
                    {job.videoUrl}
                  </a>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </section>

      {logs.length > 0 ? (
        <section className="rounded-lg border border-line bg-surface p-3">
          <div className="mb-1.5 text-xs font-medium text-fg-muted">运行日志</div>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-fg-muted">
            {logs.join("\n")}
          </pre>
        </section>
      ) : null}
    </div>
  );
}
