/** 对接云端 /template 与 /api/sprites/{id}/preview，将真实云端 Remotion 轨道挂入同文档 DOM 供端侧透明渲染。 */
import { useEffect, useLayoutEffect, useRef } from "react";
import {
  AbsoluteFill,
  continueRender,
  delayRender,
  getRemotionEnvironment,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";

export interface CloudTemplateSummary {
  templateId: string;
  name: string;
  trackCount: number;
  description?: string;
}

interface RawTrackParam {
  key: string;
  numberValue?: number;
  stringValue?: string;
  boolValue?: boolean;
}

interface RawRemotionTrack {
  id: string;
  target: string;
  start?: number;
  duration?: number | null;
  spriteId?: string;
  textTarget?: string;
  editor?: {
    remotion?: {
      parameters?: RawTrackParam[];
      transform?: Record<string, number>;
    };
  };
}

interface SpriteRuntime {
  createRoot: (container: HTMLElement) => {
    render: (element: unknown) => void;
    unmount: () => void;
  };
  jsx: (type: unknown, props: Record<string, unknown>) => unknown;
  Player: unknown;
  Comp: unknown;
}

interface PlayerHandle {
  seekTo: (frame: number) => void;
  pause: () => void;
}

export interface LoadedCloudTrack {
  id: string;
  spriteId: string;
  textTarget: string;
  startSeconds: number;
  durationSeconds: number | null;
  width: number;
  height: number;
  fps: number;
  nativeDurationInFrames: number;
  values: Record<string, unknown>;
  transform: Record<string, number>;
  runtime: SpriteRuntime;
}

export interface LoadedCloudTemplate {
  templateId: string;
  name: string;
  width: number;
  height: number;
  fps: number;
  tracks: LoadedCloudTrack[];
}

export interface CloudTemplateStageProps extends Record<string, unknown> {
  tracks: LoadedCloudTrack[];
  loopToFill: boolean;
  transparentBg: boolean;
}

/** 合并云端模板的轨道覆盖参数到 Sprite 默认配置。 */
function mergeValues(
  defaults: Record<string, unknown>,
  params: RawTrackParam[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...defaults };
  for (const item of params) {
    if (!item?.key) continue;
    if (typeof item.numberValue === "number") next[item.key] = item.numberValue;
    else if (typeof item.stringValue === "string") next[item.key] = item.stringValue;
    else if (typeof item.boolValue === "boolean") next[item.key] = item.boolValue;
  }
  return next;
}

/** 从预打包的 /api/sprites/{id}/preview HTML 中提取同文档可挂载的 Sprite 运行时。 */
function extractSpriteFromPreviewHtml(html: string): {
  runtime: SpriteRuntime;
  config: Record<string, unknown>;
  composition: { width: number; height: number; fps: number; duration_in_frames: number };
  fonts: { family?: string; weight?: string; descriptors?: { weight?: string; style?: string }; url?: string }[];
} {
  const hostMatch = html.match(/<script[^>]*id="imv-preview-host"[^>]*>([\s\S]*?)<\/script>/);
  const fontsMatch = html.match(/<script[^>]*id="imv-preview-fonts"[^>]*>([\s\S]*?)<\/script>/);
  const scriptMatch = html.match(/<script>(\/\*\s*imv-preview-protocol[\s\S]*?)<\/script>/);
  if (!scriptMatch) {
    throw new Error("预览页面缺少 imv-preview-protocol 脚本");
  }

  const hostRaw = hostMatch ? hostMatch[1] : "null";
  const hostJson = JSON.parse(hostRaw) as { config?: Record<string, unknown> } | null;
  const fonts = fontsMatch
    ? (JSON.parse(fontsMatch[1]) as {
        family?: string;
        weight?: string;
        descriptors?: { weight?: string; style?: string };
        url?: string;
      }[])
    : [];

  const jsCode = scriptMatch[1].split("/*! Bundled license")[0].trim();
  const rootMatch = jsCode.match(
    /\(0,([A-Za-z0-9_$]+)\.createRoot\)\(document\.getElementById\("root"\)\)\.render\(\(0,([A-Za-z0-9_$]+)\.jsx\)\(([A-Za-z0-9_$]+),\{\}\)\)/,
  );
  const playerMatch = jsCode.match(
    /\(0,([A-Za-z0-9_$]+)\.jsx\)\(([A-Za-z0-9_$]+),\{ref:([A-Za-z0-9_$]+),component:([A-Za-z0-9_$]+),inputProps:/,
  );
  const compMatch = jsCode.match(
    /composition:\{width:(\d+),height:(\d+),fps:(\d+),duration_in_frames:(\d+)\}/,
  );
  if (!rootMatch || !playerMatch || !compMatch) {
    throw new Error("无法解析 Sprite 预览脚本的播放器入口");
  }

  const [, createRootNs, jsxNs] = rootMatch;
  const [, , playerVar, , compVar] = playerMatch;
  const composition = {
    width: Number(compMatch[1]),
    height: Number(compMatch[2]),
    fps: Number(compMatch[3]),
    duration_in_frames: Number(compMatch[4]),
  };

  const tailRegex = /[A-Za-z0-9_$]+\(\);\s*\}\)\(\);?\s*$/;
  if (!tailRegex.test(jsCode)) {
    throw new Error("无法定位 Sprite 预览脚本的启动尾段");
  }
  const patched = jsCode.replace(
    tailRegex,
    `return { createRoot: ${createRootNs}.createRoot, jsx: ${jsxNs}.jsx, Player: ${playerVar}, Comp: ${compVar} }; })()`,
  );

  // 临时挂载 imv-preview-host 供脚本初始化读取精确的 box 与 config，随后立即清理。
  const prev = document.getElementById("imv-preview-host");
  const tempScript = document.createElement("script");
  tempScript.type = "application/json";
  tempScript.id = "imv-preview-host";
  tempScript.textContent = hostRaw;
  if (prev) prev.remove();
  document.body.appendChild(tempScript);
  try {
    const factory = new Function(`return (\n${patched}\n);`) as () => SpriteRuntime;
    return {
      runtime: factory(),
      config: hostJson?.config ?? {},
      composition,
      fonts: Array.isArray(fonts) ? fonts : [],
    };
  } finally {
    tempScript.remove();
    if (prev) document.body.appendChild(prev);
  }
}

/** 仅按需加载当前模板配置实际引用到的云端字体，超时或失败自动回退系统字体。 */
async function loadReferencedFonts(
  baseUrl: string,
  values: Record<string, unknown>,
  fonts: { family?: string; weight?: string; descriptors?: { weight?: string; style?: string }; url?: string }[],
  log: (line: string) => void,
) {
  const needed = new Set<string>();
  for (const [key, val] of Object.entries(values)) {
    if (typeof val === "string" && /font/i.test(key) && val.trim()) needed.add(val.trim());
  }
  const matched = fonts.filter((item) => item.family && item.url && needed.has(item.family));
  await Promise.all(
    matched.map(async (item) => {
      const family = item.family!;
      const url = new URL(item.url!, baseUrl).href;
      const weight = item.descriptors?.weight ?? item.weight ?? "400";
      const style = item.descriptors?.style ?? "normal";
      let timer: number | undefined;
      try {
        const face = new FontFace(family, `url("${url}")`, { weight, style });
        const loaded = await Promise.race([
          face.load(),
          new Promise<never>((_, reject) => {
            timer = window.setTimeout(() => reject(new Error("字体加载超时")), 10_000);
          }),
        ]);
        document.fonts.add(loaded);
        log(`云端字体加载成功: ${family} (${weight})`);
      } catch (error) {
        log(`云端字体 ${family} 未加载，回退系统字体: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (timer !== undefined) window.clearTimeout(timer);
      }
    }),
  );
}

/** 拉取云端模板目录（GET /template）。 */
export async function fetchCloudTemplateList(baseUrl: string): Promise<CloudTemplateSummary[]> {
  const res = await fetch(`${baseUrl}/template`);
  if (!res.ok) throw new Error(`拉取 /template 失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { templates?: CloudTemplateSummary[] };
  return Array.isArray(data.templates) ? data.templates : [];
}

/** 拉取指定云端模板详情并加载其中所有 target=remotion 轨道对应的真实 Sprite。 */
export async function loadCloudTemplateBundle(
  baseUrl: string,
  templateId: string,
  log: (line: string) => void,
): Promise<LoadedCloudTemplate> {
  const detailRes = await fetch(`${baseUrl}/template/${encodeURIComponent(templateId)}`);
  if (!detailRes.ok) throw new Error(`拉取模板详情失败（HTTP ${detailRes.status}）`);
  const detailJson = (await detailRes.json()) as {
    template?: { name?: string; tracks?: { tracks?: RawRemotionTrack[] } };
  };
  const tpl = detailJson.template;
  const remotionTracks = (tpl?.tracks?.tracks ?? []).filter(
    (item) => item.target === "remotion" && item.spriteId,
  );
  if (remotionTracks.length === 0) {
    throw new Error("该云端模板不包含 Remotion（target=remotion）轨道");
  }

  const loadedTracks: LoadedCloudTrack[] = [];
  for (const track of remotionTracks) {
    const spriteId = track.spriteId!;
    log(`拉取 Remotion Sprite: ${spriteId} (${track.textTarget ?? "layer"})`);
    const previewRes = await fetch(`${baseUrl}/api/sprites/${encodeURIComponent(spriteId)}/preview`);
    if (!previewRes.ok) throw new Error(`拉取 Sprite ${spriteId} 预览失败（HTTP ${previewRes.status}）`);
    const extracted = extractSpriteFromPreviewHtml(await previewRes.text());
    const mergedValues = mergeValues(extracted.config, track.editor?.remotion?.parameters ?? []);
    await loadReferencedFonts(baseUrl, mergedValues, extracted.fonts, log);
    loadedTracks.push({
      id: track.id,
      spriteId,
      textTarget: track.textTarget ?? "remotion",
      startSeconds: typeof track.start === "number" ? track.start : 0,
      durationSeconds: typeof track.duration === "number" ? track.duration : null,
      width: extracted.composition.width,
      height: extracted.composition.height,
      fps: extracted.composition.fps,
      nativeDurationInFrames: extracted.composition.duration_in_frames,
      values: mergedValues,
      transform: track.editor?.remotion?.transform ?? {},
      runtime: extracted.runtime,
    });
  }

  const primary = loadedTracks[0];
  return {
    templateId,
    name: tpl?.name || templateId,
    width: primary.width,
    height: primary.height,
    fps: primary.fps,
    tracks: loadedTracks,
  };
}

/** 单个云端 Sprite 图层：挂载到同文档 DOM，并随外层 Remotion 帧号同步推进内部 Player。 */
function CloudSpriteLayer({ track, loopToFill }: { track: LoadedCloudTrack; loopToFill: boolean }) {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const { isRendering } = getRemotionEnvironment();
  const hostRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<PlayerHandle | null>(null);

  const startFrame = Math.max(0, Math.round(track.startSeconds * fps));
  const trackFrames =
    track.durationSeconds !== null && track.durationSeconds > 0
      ? Math.max(1, Math.round(track.durationSeconds * fps))
      : durationInFrames;

  const visible = loopToFill ? true : frame >= startFrame && frame < startFrame + trackFrames;
  const targetInnerFrames = Math.max(track.nativeDurationInFrames, Math.min(trackFrames, durationInFrames));
  const localFrame = loopToFill
    ? frame % Math.max(1, track.nativeDurationInFrames)
    : Math.max(0, Math.min(targetInnerFrames - 1, frame - startFrame));

  useLayoutEffect(() => {
    const container = hostRef.current;
    if (!container) return;
    const root = track.runtime.createRoot(container);
    root.render(
      track.runtime.jsx(track.runtime.Player, {
        ref: (instance: PlayerHandle | null) => {
          playerRef.current = instance;
          instance?.pause();
          instance?.seekTo(localFrame);
        },
        component: track.runtime.Comp,
        inputProps: { values: track.values, transform: track.transform, background: "", requestId: 1 },
        compositionWidth: track.width,
        compositionHeight: track.height,
        durationInFrames: loopToFill ? track.nativeDurationInFrames : targetInnerFrames,
        fps: track.fps,
        controls: false,
        alwaysShowControls: false,
        loop: false,
        clickToPlay: false,
        doubleClickToFullscreen: false,
        spaceKeyToPlayOrPause: false,
        allowFullscreen: false,
        initiallyMuted: true,
        style: { width: "100%", height: "100%" },
      }),
    );
    return () => {
      playerRef.current = null;
      queueMicrotask(() => root.unmount());
    };
  }, [track, loopToFill, targetInnerFrames]);

  useEffect(() => {
    if (!isRendering) {
      playerRef.current?.seekTo(localFrame);
      return;
    }
    const handle = delayRender(`sync-sprite-${track.id}-${localFrame}`);
    let rafId = 0;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      continueRender(handle);
    };
    const sync = () => {
      playerRef.current?.pause();
      playerRef.current?.seekTo(localFrame);
      rafId = requestAnimationFrame(done);
    };
    rafId = requestAnimationFrame(sync);
    return () => {
      cancelAnimationFrame(rafId);
      done();
    };
  }, [frame, localFrame, isRendering, track.id]);

  return (
    <div
      ref={hostRef}
      style={{ position: "absolute", inset: 0, visibility: visible ? "visible" : "hidden" }}
    />
  );
}

/** 纯 Remotion 云端模板透明舞台：透明模式下不绘制背景底色，与服务端 overlay-worker 保持一致。 */
export function CloudTemplateStage({ tracks, loopToFill, transparentBg }: CloudTemplateStageProps) {
  return (
    <AbsoluteFill style={transparentBg ? undefined : { backgroundColor: "#0f172a" }}>
      {tracks.map((track) => (
        <CloudSpriteLayer key={`${track.id}-${track.spriteId}`} track={track} loopToFill={loopToFill} />
      ))}
    </AbsoluteFill>
  );
}
