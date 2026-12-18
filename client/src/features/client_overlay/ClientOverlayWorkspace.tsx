/** 端侧透明叠加与云端 IMS 合成工作区：拉取云端模板渲染 3 Mbps VP9+Alpha WebM，并提交 overlayUrl 闭环合成。 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Player } from "@remotion/player";
import {
  canRenderMediaOnWeb,
  renderMediaOnWeb,
  type CanRenderMediaOnWebResult,
  type RenderMediaOnWebProgress,
  type WebRendererHardwareAcceleration,
} from "@remotion/web-renderer";
import { CheckCircle2, Cloud, Download, Film, Loader2, RefreshCw, Send, Square, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiBase } from "@/lib/api-base";
import { createComposition, getComposition, type CompositionTask } from "@/features/video_composition/api";
import {
  CloudTemplateStage,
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

interface RenderSummary {
  url: string;
  sizeBytes: number;
  elapsedMs: number;
  frames: number;
  codec: string;
  bitrateBps: number;
  mimeType: string;
  filename: string;
  transparent: boolean;
}

/** 透明底纹样式：用于区分真实透明通道与黑色画面。 */
const CHECKERBOARD_STYLE = {
  backgroundColor: "#25252b",
  backgroundImage: "conic-gradient(#35353d 25%, transparent 0 50%, #35353d 0 75%, transparent 0)",
  backgroundSize: "24px 24px",
};

/** 端侧透明叠加工作区：支持云端模板端侧高码率渲染及 overlayUrl 提交至云端 IMS 合成。 */
export function ClientOverlayWorkspace() {
  const overlayUrlId = useId();
  const materialUrlId = useId();
  const titleId = useId();

  const serviceBase = apiBase();
  const [loadingCloud, setLoadingCloud] = useState(false);
  const [cloudError, setCloudError] = useState("");
  const [templates, setTemplates] = useState<CloudTemplateSummary[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const [loadedTemplate, setLoadedTemplate] = useState<LoadedCloudTemplate | null>(null);
  const [loopToFill, setLoopToFill] = useState(true);
  const [useCloudResolution, setUseCloudResolution] = useState(true);

  const [formatId, setFormatId] = useState<OutputFormatPreset["id"]>("webm-vp9");
  const [resolutionId, setResolutionId] = useState(RESOLUTION_PRESETS[0].id);
  const [seconds, setSeconds] = useState<number>(5);
  const [bitrateBps, setBitrateBps] = useState<number>(DEFAULT_OVERLAY_BITRATE);
  const [hwAccel, setHwAccel] = useState<WebRendererHardwareAcceleration>("no-preference");

  const [checking, setChecking] = useState(false);
  const [capability, setCapability] = useState<CanRenderMediaOnWebResult | null>(null);
  const [checkError, setCheckError] = useState("");

  const [rendering, setRendering] = useState(false);
  const [progress, setProgress] = useState<RenderMediaOnWebProgress | null>(null);
  const [renderError, setRenderError] = useState("");
  const [summary, setSummary] = useState<RenderSummary | null>(null);
  const [logs, setLogs] = useState<string[]>([]);

  const [overlayUrl, setOverlayUrl] = useState("");
  const [materialUrl, setMaterialUrl] = useState("");
  const [materialType, setMaterialType] = useState<"video" | "image">("video");
  const [compositionTitle, setCompositionTitle] = useState("");
  const [submittingIms, setSubmittingIms] = useState(false);
  const [imsError, setImsError] = useState("");
  const [imsTask, setImsTask] = useState<CompositionTask | null>(null);

  const outputUrlRef = useRef("");
  const abortRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const outputFormat = useMemo(
    () => OUTPUT_FORMATS.find((item) => item.id === formatId) ?? OUTPUT_FORMATS[0],
    [formatId],
  );
  const resolution = useMemo(
    () => RESOLUTION_PRESETS.find((item) => item.id === resolutionId) ?? RESOLUTION_PRESETS[0],
    [resolutionId],
  );
  const compositionWidth = loadedTemplate && useCloudResolution ? loadedTemplate.width : resolution.width;
  const compositionHeight = loadedTemplate && useCloudResolution ? loadedTemplate.height : resolution.height;
  const fps = loadedTemplate ? loadedTemplate.fps : 30;
  const durationInFrames = Math.max(1, Math.round(seconds * fps));

  const stageProps = useMemo<CloudTemplateStageProps>(
    () => ({
      tracks: loadedTemplate?.tracks ?? [],
      loopToFill,
      transparentBg: outputFormat.transparent,
    }),
    [loadedTemplate, loopToFill, outputFormat.transparent],
  );

  /** 追加带时间戳的诊断日志，便于真机或桌面端排查编码与提交流程。 */
  function appendLog(line: string) {
    const stamp = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    setLogs((prev) => [`[${stamp}] ${line}`, ...prev].slice(0, 60));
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

  /** 拉取并加载选中云端模板内的 Remotion Sprite 图层。 */
  async function handleSelectTemplate(templateId: string) {
    setSelectedTemplateId(templateId);
    if (!templateId) {
      setLoadedTemplate(null);
      return;
    }
    setLoadingCloud(true);
    setCloudError("");
    try {
      const bundle = await loadCloudTemplateBundle(serviceBase, templateId, appendLog);
      setLoadedTemplate(bundle);
      appendLog(`云端模板「${bundle.name}」就绪: ${bundle.tracks.length} 条 Remotion 轨 (${bundle.width}×${bundle.height} @ ${bundle.fps}fps)`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setCloudError(msg);
      setLoadedTemplate(null);
      appendLog(`加载云端模板失败: ${msg}`);
    } finally {
      setLoadingCloud(false);
    }
  }

  /** 检测当前设备在指定格式、分辨率与数值码率下的端侧可编码能力。 */
  async function runCapabilityCheck() {
    setChecking(true);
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
      setCapability(result);
      appendLog(
        `能力检测 (${outputFormat.id}, ${compositionWidth}×${compositionHeight}, ${(bitrateBps / 1_000_000).toFixed(1)}Mbps): canRender=${result.canRender}, codec=${result.resolvedVideoCodec ?? "none"}`,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setCheckError(msg);
      appendLog(`能力检测异常: ${msg}`);
    } finally {
      setChecking(false);
    }
  }

  /** 使用 @remotion/web-renderer 在端侧编码透明 WebM 并生成可下载预览对象。 */
  async function handleRender() {
    if (rendering || !loadedTemplate) return;
    setRendering(true);
    setRenderError("");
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
      `开始端侧合成「${loadedTemplate.name}」: ${outputFormat.id}, ${compositionWidth}×${compositionHeight}, ${durationInFrames}帧, ${(bitrateBps / 1_000_000).toFixed(1)}Mbps`,
    );

    try {
      const { getBlob } = await renderMediaOnWeb({
        composition: {
          component: CloudTemplateStage,
          id: `client-overlay-${loadedTemplate.templateId.slice(0, 8)}`,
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
        onProgress: (p) => setProgress(p),
      });
      const blob = await getBlob();
      const elapsedMs = performance.now() - startedAt;
      if (outputUrlRef.current) URL.revokeObjectURL(outputUrlRef.current);
      const url = URL.createObjectURL(blob);
      outputUrlRef.current = url;
      const filename = `overlay-${loadedTemplate.templateId.slice(0, 8)}-${compositionWidth}x${compositionHeight}-${seconds}s.${outputFormat.ext}`;
      setSummary({
        url,
        sizeBytes: blob.size,
        elapsedMs,
        frames: durationInFrames,
        codec: outputFormat.videoCodec,
        bitrateBps,
        mimeType: outputFormat.mimeType,
        filename,
        transparent: outputFormat.transparent,
      });
      appendLog(
        `端侧合成完成: ${(blob.size / 1024).toFixed(1)} KB, 耗时 ${(elapsedMs / 1000).toFixed(2)}s (${(durationInFrames / (elapsedMs / 1000)).toFixed(1)} fps)`,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setRenderError(msg);
      appendLog(`端侧合成失败: ${msg}`);
    } finally {
      abortRef.current = null;
      setRendering(false);
    }
  }

  /** 提交携带 overlayUrl 的云端 IMS 合成任务并启动状态轮询。 */
  async function handleSubmitIms() {
    setImsError("");
    setSubmittingIms(true);
    try {
      const payload = buildOverlayCompositionPayload({
        styleId: selectedTemplateId,
        overlayUrl,
        materialUrl,
        materialType,
        durationSeconds: seconds,
        title: compositionTitle,
      });
      const taskId = await createComposition(payload, serviceBase);
      appendLog(`已提交端云协同 IMS 任务: ${taskId}`);
      const initial = await getComposition(taskId, undefined, serviceBase);
      setImsTask(initial);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setImsError(msg);
      appendLog(`提交 IMS 任务失败: ${msg}`);
    } finally {
      setSubmittingIms(false);
    }
  }

  /** 手动刷新当前 IMS 任务状态。 */
  async function refreshImsTask() {
    if (!imsTask) return;
    try {
      const next = await getComposition(imsTask.taskId, undefined, serviceBase);
      setImsTask(next);
      appendLog(`IMS 任务 ${next.taskId.slice(0, 8)} 状态: ${next.status} / ${next.stage}`);
    } catch (error) {
      setImsError(error instanceof Error ? error.message : String(error));
    }
  }

  useEffect(() => {
    void loadTemplates();
  }, [serviceBase]);

  useEffect(() => {
    void runCapabilityCheck();
  }, [outputFormat.id, compositionWidth, compositionHeight, bitrateBps, hwAccel]);

  useEffect(() => {
    if (!imsTask || imsTask.status === "succeeded" || imsTask.status === "failed") return;
    pollTimerRef.current = window.setTimeout(() => {
      void refreshImsTask();
    }, 5000);
    return () => {
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [imsTask]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current);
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
            端侧使用 WebCodecs 渲染透明 VP9+Alpha WebM（默认 3 Mbps 高清描边），上传后通过 overlayUrl 直提服务端无损重封装并交由阿里云 IMS 叠加。
          </p>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => void loadTemplates()} disabled={loadingCloud}>
          {loadingCloud ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
          刷新模板
        </Button>
      </header>

      <section className="grid gap-4 rounded-lg border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-medium text-fg">
            <Cloud className="size-4" />
            1. 选择云端模板（当前服务：{serviceBase}）
          </div>
          {loadedTemplate ? (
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
              disabled={loadingCloud}
            >
              {item.name}
            </Button>
          ))}
          {!loadingCloud && templates.length === 0 ? (
            <span className="text-xs text-fg-muted">当前服务暂无模板，请在设置中确认服务地址后刷新。</span>
          ) : null}
        </div>
        {cloudError ? <p className="text-xs text-destructive">{cloudError}</p> : null}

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
            <Label className="text-xs text-fg-muted">时长</Label>
            <div className="flex flex-wrap gap-1.5">
              {DURATION_PRESETS.map((item) => (
                <Button
                  key={item.value}
                  type="button"
                  size="sm"
                  variant={seconds === item.value ? "default" : "outline"}
                  onClick={() => setSeconds(item.value)}
                  disabled={rendering}
                >
                  {item.label}
                </Button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs text-fg-muted">分辨率与硬件加速</Label>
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
                {loopToFill ? "循环铺满时长" : "按原轨道时序"}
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
              disabled={rendering || !loadedTemplate || capability?.canRender === false}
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
      </section>

      <section className="grid gap-4 md:grid-cols-2">
        <div className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-4">
          <div className="text-sm font-medium text-fg">2A. 实时 DOM 预览（透明底纹）</div>
          <div
            className="mx-auto flex w-full max-w-[280px] items-center justify-center overflow-hidden rounded-md border border-line"
            style={{ ...(outputFormat.transparent ? CHECKERBOARD_STYLE : {}), aspectRatio: `${compositionWidth} / ${compositionHeight}` }}
          >
            {loadedTemplate ? (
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
            <p className="text-xs text-fg-muted">
              {(summary.sizeBytes / 1024).toFixed(1)} KB · 耗时 {(summary.elapsedMs / 1000).toFixed(2)}s ·{" "}
              {(summary.frames / (summary.elapsedMs / 1000)).toFixed(1)} fps · 目标码率 {(summary.bitrateBps / 1_000_000).toFixed(1)} Mbps
            </p>
          ) : null}
        </div>
      </section>

      <section className="grid gap-3 rounded-lg border border-line bg-surface p-4">
        <div className="text-sm font-medium text-fg">3. 提交云端 IMS 叠加合成（overlayUrl）</div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={overlayUrlId} className="text-xs text-fg-muted">透明叠加视频公网直链（overlayUrl）</Label>
            <Input
              id={overlayUrlId}
              placeholder="https://oss.joyfile.net/.../overlay.webm"
              value={overlayUrl}
              onChange={(e) => setOverlayUrl(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={materialUrlId} className="text-xs text-fg-muted">底片素材公网直链（materials[0].fileUrl）</Label>
            <Input
              id={materialUrlId}
              placeholder="https://oss.joyfile.net/.../background.mp4"
              value={materialUrl}
              onChange={(e) => setMaterialUrl(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={titleId} className="text-xs text-fg-muted">可选标题（留空跳过提词模型）</Label>
            <Input
              id={titleId}
              placeholder="留空不触发服务端标题生成"
              value={compositionTitle}
              onChange={(e) => setCompositionTitle(e.target.value)}
            />
          </div>
          <div className="flex items-end gap-2">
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
              图片底片
            </Button>
            <Button type="button" size="sm" onClick={() => void handleSubmitIms()} disabled={submittingIms}>
              {submittingIms ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
              提交云端 IMS 叠加
            </Button>
          </div>
        </div>
        {imsError ? <p className="text-xs text-destructive">{imsError}</p> : null}
        {imsTask ? (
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
