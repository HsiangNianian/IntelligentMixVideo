/** 对接云端 /template 与 /api/sprites/{id}/preview，在无同源权限的 sandbox iframe 中隔离执行预览包，仅回传纯像素 ImageBitmap 供端侧透明渲染。 */
import { useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { fixedTextValues } from "@/features/sprites/parameters";
import { toFrames } from "@/lib/frame-time";
import {
  AbsoluteFill,
  useCurrentFrame,
  useDelayRender,
  useRemotionEnvironment,
  useVideoConfig,
} from "remotion";
import type { SubtitleCue } from "./shotArrange";

export interface CloudTemplateSummary {
  templateId: string;
  name: string;
  trackCount: number;
  description?: string;
}

export interface RawTrackParam {
  key: string;
  numberValue?: number;
  stringValue?: string;
  boolValue?: boolean;
  stringListValue?: { values?: string[] } | string[];
  numberListValue?: { values?: number[] } | number[];
}

export interface RawTemplateTrack {
  id: string;
  target: string;
  language?: string;
  enabled?: boolean;
  startMode?: string;
  start?: number;
  duration?: number | null;
  spriteId?: string;
  textTarget?: string;
  transitionBoundary?: number | null;
  editor?: {
    remotion?: {
      businessTarget?: string;
      fixedText?: string;
      fixedTextEn?: string;
      parameters?: RawTrackParam[];
      transform?: Record<string, number>;
    };
  };
}

interface PreviewFontEntry {
  family?: string;
  weight?: string;
  descriptors?: { weight?: string; style?: string };
  url?: string;
}

export interface InlinedFontAsset {
  family: string;
  weight: string;
  style: string;
  dataUrl: string;
}

export interface LoadedCloudTrack {
  id: string;
  spriteId: string;
  textTarget: string;
  language: string;
  textProp?: string;
  keywordsProp?: string;
  startSeconds: number;
  startPercent?: number | null;
  durationSeconds: number | null;
  width: number;
  height: number;
  fps: number;
  nativeDurationInFrames: number;
  values: Record<string, unknown>;
  transform: Record<string, number>;
  hostRaw: string;
  patchedBundleJs: string;
  fonts: InlinedFontAsset[];
  subtitleCues?: SubtitleCue[];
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

export interface RequestedTextOverrides {
  title?: string;
  subtitle?: string;
  subtitleCues?: SubtitleCue[];
}

export interface ActiveRemotionTrackPlan {
  track: RawTemplateTrack;
  textTarget: string;
  language: string;
  startSeconds: number;
  startPercent: number | null;
  durationSeconds: number | null;
}

/** 沙箱隔离策略：禁用同源、网络访问与表单提交，仅允许内联脚本与 data/blob 媒体和字体。 */
export const SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none';";

const FRAME_TIMEOUT_MS = 10_000;
const READY_TIMEOUT_MS = 15_000;

/** 将任意 JSON 安全嵌入 HTML <script> 标签，转义尖括号与换行分隔符防止闭合标签注入。 */
function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** 按服务端 remotion.py 规则筛选有效 Remotion 轨道，过滤禁用轨、关闭的英文轨与转场轨，并继承绑定文字对象的时序。 */
export function selectActiveRemotionTracks(template: {
  transitionEnabled?: boolean;
  tracks?: RawTemplateTrack[];
}): ActiveRemotionTrackPlan[] {
  const allTracks = template.tracks ?? [];
  const enabledEnglishTargets = new Set(
    allTracks
      .filter(
        (item) =>
          (item.target === "title" || item.target === "subtitle") &&
          item.language === "en" &&
          item.enabled !== false,
      )
      .map((item) => item.target),
  );

  const plans: ActiveRemotionTrackPlan[] = [];
  for (const track of allTracks) {
    if (track.target !== "remotion" || !track.spriteId) continue;
    if (track.enabled === false) continue;
    // 转场需要真实镜头切点；关闭转场或端侧纯叠加阶段不渲染未定位的转场轨。
    if (track.transitionBoundary !== undefined && track.transitionBoundary !== null) {
      if (template.transitionEnabled === false) continue;
      continue;
    }
    const language = track.language ?? "zh";
    const editor = track.editor?.remotion;
    const textTarget = editor?.fixedText !== undefined ? "bubble" : track.textTarget ?? editor?.businessTarget ?? "remotion";
    if (language === "en" && !enabledEnglishTargets.has(textTarget)) continue;

    let startSeconds = typeof track.start === "number" ? track.start : 0;
    let startPercent: number | null = track.startMode === "percent" && typeof track.start === "number" ? track.start : null;
    let durationSeconds = typeof track.duration === "number" ? track.duration : null;

    // 新文字槽位（textTarget=title/subtitle）沿用被替代文字对象的实际起止区间，与服务端 remotion.py 保持一致。
    if (track.textTarget === "title" || track.textTarget === "subtitle") {
      const boundText = allTracks.find(
        (item) => item.target === track.textTarget && (item.language ?? "zh") === language,
      );
      if (boundText) {
        if (boundText.enabled === false) continue;
        if (boundText.startMode === "percent" && typeof boundText.start === "number") {
          startPercent = boundText.start;
          startSeconds = 0;
        } else if (typeof boundText.start === "number") {
          startPercent = null;
          startSeconds = boundText.start;
        }
        durationSeconds = typeof boundText.duration === "number" ? boundText.duration : null;
      }
    }

    plans.push({
      track,
      textTarget,
      language,
      startSeconds,
      startPercent,
      durationSeconds,
    });
  }
  return plans;
}

/** 合并云端模板的轨道覆盖参数到 Sprite 默认配置，完整支持标量与 stringListValue/numberListValue 数组覆盖。 */
export function mergeValues(
  defaults: Record<string, unknown>,
  params: RawTrackParam[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...defaults };
  for (const item of params) {
    if (!item?.key) continue;
    if (item.stringListValue !== undefined) {
      const list = Array.isArray(item.stringListValue)
        ? item.stringListValue
        : Array.isArray(item.stringListValue.values)
          ? item.stringListValue.values
          : null;
      if (list) next[item.key] = [...list];
    } else if (item.numberListValue !== undefined) {
      const list = Array.isArray(item.numberListValue)
        ? item.numberListValue
        : Array.isArray(item.numberListValue.values)
          ? item.numberListValue.values
          : null;
      if (list) next[item.key] = [...list];
    } else if (typeof item.numberValue === "number") {
      next[item.key] = item.numberValue;
    } else if (typeof item.stringValue === "string") {
      next[item.key] = item.stringValue;
    } else if (typeof item.boolValue === "boolean") {
      next[item.key] = item.boolValue;
    }
  }
  return next;
}

/** 在对象副本上按点路径设置属性值，避免污染模板原始默认配置。 */
function setNestedPath(target: Record<string, unknown>, path: string, value: unknown): boolean {
  const parts = path.split(".").filter(Boolean);
  if (parts.length === 0) return false;
  let current: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    const next = current[key];
    if (!next || typeof next !== "object" || Array.isArray(next)) return false;
    current[key] = { ...(next as Record<string, unknown>) };
    current = current[key] as Record<string, unknown>;
  }
  current[parts[parts.length - 1]] = value;
  return true;
}

/** 将请求中的标题、静态字幕或分镜字幕时间轴注入对应 textTarget 的 Sprite 副本，并清理模板示例关键词。 */
export function applyRequestedText(
  track: LoadedCloudTrack,
  overrides: RequestedTextOverrides,
): LoadedCloudTrack {
  const target = track.textTarget;
  if (target === "subtitle" && overrides.subtitleCues) {
    if (!overrides.subtitleCues.length) return { ...track, subtitleCues: [] };
    const first = applyRequestedText({ ...track, subtitleCues: undefined }, { subtitle: overrides.subtitleCues[0].text });
    return { ...first, subtitleCues: overrides.subtitleCues };
  }
  const replacement =
    target === "title"
      ? overrides.title?.trim()
      : target === "subtitle"
        ? overrides.subtitle?.trim()
        : undefined;
  if (!replacement) return track;

  const nextValues: Record<string, unknown> = structuredClone(track.values);
  const candidates = [
    ...(track.textProp ? [track.textProp] : []),
    "text",
    "0_text",
    target,
  ];
  let injected = false;
  for (const key of candidates) {
    if (key.includes(".")) {
      if (setNestedPath(nextValues, key, replacement)) {
        injected = true;
        break;
      }
    } else if (key in nextValues || key === track.textProp) {
      nextValues[key] = replacement;
      injected = true;
      break;
    }
  }
  if (!injected) {
    nextValues[track.textProp || "text"] = replacement;
  }

  // 替换文案后清空模板自带的示例关键词，避免旧示例词错误高亮新文案。
  const keywordsKey = track.keywordsProp || ("keywords" in nextValues ? "keywords" : "");
  if (keywordsKey) {
    if (keywordsKey.includes(".")) setNestedPath(nextValues, keywordsKey, []);
    else if (Array.isArray(nextValues[keywordsKey])) nextValues[keywordsKey] = [];
  }

  return { ...track, values: nextValues };
}

/** 将外层合成帧号按真实秒数换算到单个 Sprite 自身的帧率与可见区间，支持秒与百分比起点。 */
export function resolveTrackFrame(params: {
  frame: number;
  compositionFps: number;
  compositionDurationInFrames: number;
  track: Pick<LoadedCloudTrack, "startSeconds" | "startPercent" | "durationSeconds" | "fps" | "nativeDurationInFrames"> & { textTarget?: string };
  loopToFill: boolean;
}): {
  visible: boolean;
  localFrame: number;
  targetInnerFrames: number;
} {
  const compFps = Math.max(1, params.compositionFps);
  const spriteFps = Math.max(1, params.track.fps);
  const nativeFrames = Math.max(1, params.track.nativeDurationInFrames);
  const compTime = params.frame / compFps;
  const compDuration = params.compositionDurationInFrames / compFps;

  const start =
    typeof params.track.startPercent === "number" && Number.isFinite(params.track.startPercent)
      ? Math.max(0, (compDuration * params.track.startPercent) / 100)
      : Math.max(0, params.track.startSeconds);
  const end =
    params.track.durationSeconds !== null && params.track.durationSeconds > 0
      ? Math.min(compDuration, start + params.track.durationSeconds)
      : compDuration;
  // 气泡和模板编辑器按相同规则取整到帧，裁短时按实际可见时长播放动画。
  const bubble = params.track.textTarget === "bubble";
  const first = bubble ? toFrames(start, compFps) / compFps : start;
  const last = bubble ? toFrames(end, compFps) / compFps : end;
  const visible = compTime >= first - 1e-6 && compTime < last - 1e-6;

  const windowSpriteFrames = Math.max(1, Math.round((last - first) * spriteFps));
  const targetInnerFrames = params.loopToFill
    ? nativeFrames
    : bubble ? windowSpriteFrames : Math.max(nativeFrames, windowSpriteFrames);
  const elapsedSeconds = Math.max(0, compTime - first);
  const elapsedSpriteFrame = Math.max(0, Math.round(elapsedSeconds * spriteFps));
  const localFrame = params.loopToFill
    ? elapsedSpriteFrame % nativeFrames
    : Math.min(targetInnerFrames - 1, elapsedSpriteFrame);

  return { visible, localFrame, targetInnerFrames };
}

/** 结合分镜字幕时间轴计算当前帧的可见性、局部帧号与命中字幕；未提供时间轴时沿用整轨时序，显式空数组隐藏字幕。 */
export function resolveTrackCueFrame(params: {
  frame: number;
  compositionFps: number;
  compositionDurationInFrames: number;
  track: Pick<
    LoadedCloudTrack,
    "textTarget" | "startSeconds" | "startPercent" | "durationSeconds" | "fps" | "nativeDurationInFrames" | "subtitleCues"
  >;
  loopToFill: boolean;
}): {
  visible: boolean;
  localFrame: number;
  targetInnerFrames: number;
  activeText: string | null;
} {
  const cues = params.track.textTarget === "subtitle" ? params.track.subtitleCues : undefined;
  if (!cues) {
    return { ...resolveTrackFrame(params), activeText: null };
  }
  const compFps = Math.max(1, params.compositionFps);
  const spriteFps = Math.max(1, params.track.fps);
  const nativeFrames = Math.max(1, params.track.nativeDurationInFrames);
  const compTime = params.frame / compFps;
  const compDuration = params.compositionDurationInFrames / compFps;
  const trackStart =
    typeof params.track.startPercent === "number" && Number.isFinite(params.track.startPercent)
      ? Math.max(0, (compDuration * params.track.startPercent) / 100)
      : Math.max(0, params.track.startSeconds);
  const trackEnd =
    params.track.durationSeconds !== null && params.track.durationSeconds > 0
      ? Math.min(compDuration, trackStart + params.track.durationSeconds)
      : compDuration;

  const cue = cues.find((item) => {
    const start = Math.max(trackStart, item.startSeconds);
    const end = Math.min(trackEnd, item.endSeconds);
    return end > start && compTime >= start - 1e-6 && compTime < end - 1e-6;
  });
  if (!cue) {
    return { visible: false, localFrame: 0, targetInnerFrames: nativeFrames, activeText: null };
  }

  const cueStart = Math.max(trackStart, cue.startSeconds);
  const cueEnd = Math.min(trackEnd, cue.endSeconds);
  const cueSpriteFrames = Math.max(1, Math.round(Math.max(0, cueEnd - cueStart) * spriteFps));
  const targetInnerFrames = params.loopToFill ? nativeFrames : Math.max(nativeFrames, cueSpriteFrames);
  const elapsedSpriteFrame = Math.max(0, Math.round(Math.max(0, compTime - cueStart) * spriteFps));
  const localFrame = params.loopToFill
    ? elapsedSpriteFrame % nativeFrames
    : Math.min(targetInnerFrames - 1, elapsedSpriteFrame);
  return { visible: true, localFrame, targetInnerFrames, activeText: cue.text };
}

/** 将二进制字体字节编码为 data: URL，便于在 connect-src 'none' 沙箱与 SVG foreignObject 中离线绘制。 */
function bytesToDataUrl(bytes: Uint8Array, mimeType: string): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

/** 仅解析预览 HTML 中的静态元数据与脚本源码文本，绝不在宿主页面上下文编译或执行任何脚本。 */
export function parsePreviewBundle(html: string): {
  hostRaw: string;
  config: Record<string, unknown>;
  composition: { width: number; height: number; fps: number; duration_in_frames: number };
  fonts: PreviewFontEntry[];
  patchedBundleJs: string;
} {
  const hostMatch = html.match(/<script[^>]*id="imv-preview-host"[^>]*>([\s\S]*?)<\/script>/);
  const fontsMatch = html.match(/<script[^>]*id="imv-preview-fonts"[^>]*>([\s\S]*?)<\/script>/);
  const scriptMatch = html.match(/<script>(\/\*\s*imv-preview-protocol[\s\S]*?)<\/script>/);
  if (!scriptMatch) {
    throw new Error("预览页面缺少 imv-preview-protocol 脚本");
  }

  const hostRaw = hostMatch ? hostMatch[1] : "null";
  const hostJson = JSON.parse(hostRaw) as { config?: Record<string, unknown> } | null;
  const fonts = fontsMatch ? (JSON.parse(fontsMatch[1]) as PreviewFontEntry[]) : [];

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
  const patchedBundleJs = jsCode.replace(
    tailRegex,
    `return { createRoot: ${createRootNs}.createRoot, jsx: ${jsxNs}.jsx, Player: ${playerVar}, Comp: ${compVar} }; })()`,
  );

  return {
    hostRaw,
    config: hostJson?.config ?? {},
    composition,
    fonts: Array.isArray(fonts) ? fonts : [],
    patchedBundleJs,
  };
}

/** 仅按需从当前配置服务同源读取模板实际引用的云端字体，转为 data URL 注入沙箱，拒绝跨源字体拉取。 */
async function fetchInlinedFonts(
  baseUrl: string,
  values: Record<string, unknown>,
  fonts: PreviewFontEntry[],
  log: (line: string) => void,
): Promise<InlinedFontAsset[]> {
  const allowedOrigin = new URL(baseUrl).origin;
  const needed = new Set<string>();
  for (const [key, val] of Object.entries(values)) {
    if (typeof val === "string" && /font/i.test(key) && val.trim()) needed.add(val.trim());
  }
  const matched = fonts.filter((item) => item.family && item.url && needed.has(item.family));
  const results: InlinedFontAsset[] = [];

  await Promise.all(
    matched.map(async (item) => {
      const family = item.family!;
      const resolved = new URL(item.url!, baseUrl);
      if (resolved.origin !== allowedOrigin) {
        log(`已忽略跨源字体地址: ${family}`);
        return;
      }
      const weight = item.descriptors?.weight ?? item.weight ?? "400";
      const style = item.descriptors?.style ?? "normal";
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 10_000);
      try {
        const res = await fetch(resolved.href, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buffer = await res.arrayBuffer();
        const mimeType = res.headers.get("content-type")?.split(";")[0]?.trim() || "font/woff2";
        results.push({ family, weight, style, dataUrl: bytesToDataUrl(new Uint8Array(buffer), mimeType) });
        log(`云端字体已内联到沙箱: ${family} (${weight})`);
      } catch (error) {
        log(`云端字体 ${family} 加载失败，回退系统字体: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        window.clearTimeout(timer);
      }
    }),
  );
  return results;
}

/** 构造在无同源权限 `<iframe sandbox="allow-scripts">` 中运行的隔离文档：执行预览包并按指令回传纯像素 ImageBitmap。 */
export function buildTrackSandboxHtml(
  track: LoadedCloudTrack,
  channel: string,
  durationInFrames: number,
  loopToFill: boolean,
): string {
  const fontCss = track.fonts
    .map((font) => {
      const safeWeight = /^[0-9a-zA-Z\s-]+$/.test(font.weight) ? font.weight : "400";
      const safeStyle = /^(normal|italic|oblique)$/i.test(font.style) ? font.style : "normal";
      return `@font-face{font-family:${JSON.stringify(font.family)};src:url(${JSON.stringify(font.dataUrl)});font-weight:${safeWeight};font-style:${safeStyle};}`;
    })
    .join("\n")
    .replace(/<\/style/gi, "<\\/style");

  const config = {
    channel,
    width: track.width,
    height: track.height,
    fps: track.fps,
    nativeDurationInFrames: track.nativeDurationInFrames,
    durationInFrames,
    loopToFill,
    values: track.values,
    transform: track.transform,
    fonts: track.fonts,
  };

  // 转义 </script 避免预览包文本提前闭合外层 <script> 标签；hostRaw 经规范 JSON 序列化后再嵌入。
  const escapedBundle = track.patchedBundleJs.replace(/<\/script/gi, "<\\/script");
  const escapedHostRaw = safeJsonForScript(JSON.parse(track.hostRaw));

  return [
    "<!doctype html>",
    '<html lang="zh-CN"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`,
    `<style>html,body,#root{margin:0;padding:0;width:${track.width}px;height:${track.height}px;overflow:hidden;background:transparent;}${fontCss}</style>`,
    "</head><body>",
    '<div id="root"></div>',
    `<script type="application/json" id="imv-preview-host">${escapedHostRaw}</script>`,
    `<script type="application/json" id="imv-sandbox-config">${safeJsonForScript(config)}</script>`,
    "<script>",
    "(() => {",
    '  const cfg = JSON.parse(document.getElementById("imv-sandbox-config").textContent || "{}");',
    "  const channel = cfg.channel;",
    "  let playerHandle = null;",
    "  let mountedFrames = cfg.loopToFill ? cfg.nativeDurationInFrames : Math.max(cfg.nativeDurationInFrames, cfg.durationInFrames);",
    "  let currentValues = cfg.values;",
    "  let currentValuesKey = JSON.stringify(cfg.values);",
    "  let root = null;",
    "  let runtime = null;",
    '  const scratchCanvas = document.createElement("canvas");',
    "  scratchCanvas.width = cfg.width; scratchCanvas.height = cfg.height;",
    '  const scratchCtx = scratchCanvas.getContext("2d");',
    "  function post(payload, transfer) { window.parent.postMessage({ ...payload, channel }, '*', transfer || []); }",
    "  function renderPlayer(targetFrames, initialFrame, nextValues) {",
    "    mountedFrames = targetFrames;",
    "    if (nextValues !== undefined) {",
    "      currentValues = nextValues;",
    "      currentValuesKey = JSON.stringify(nextValues);",
    "    }",
    "    root.render(runtime.jsx(runtime.Player, {",
    "      ref: (instance) => { playerHandle = instance; if (instance) { instance.pause(); instance.seekTo(initialFrame); } },",
    "      component: runtime.Comp,",
    '      inputProps: { values: currentValues, transform: cfg.transform, background: "", requestId: 1 },',
    "      compositionWidth: cfg.width,",
    "      compositionHeight: cfg.height,",
    "      durationInFrames: targetFrames,",
    "      fps: cfg.fps,",
    "      controls: false, alwaysShowControls: false, loop: false, clickToPlay: false,",
    "      doubleClickToFullscreen: false, spaceKeyToPlayOrPause: false, allowFullscreen: false, initiallyMuted: true,",
    '      style: { width: cfg.width + "px", height: cfg.height + "px" },',
    "    }));",
    "  }",
    "  async function rasterizeRoot() {",
    '    const rootEl = document.getElementById("root");',
    "    const clone = rootEl.cloneNode(true);",
    '    clone.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");',
    "    const styles = Array.from(document.querySelectorAll('style')).map((el) => el.textContent || '').join('\\n');",
    "    const serialized = new XMLSerializer().serializeToString(clone);",
    "    const svg = '<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"' + cfg.width + '\" height=\"' + cfg.height + '\">' +",
    "      (styles ? '<style>' + styles.replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</style>' : '') +",
    "      '<foreignObject width=\"' + cfg.width + '\" height=\"' + cfg.height + '\">' + serialized + '</foreignObject></svg>';",
    "    const img = new Image();",
    '    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);',
    "    await img.decode();",
    "    scratchCtx.clearRect(0, 0, cfg.width, cfg.height);",
    "    scratchCtx.drawImage(img, 0, 0, cfg.width, cfg.height);",
    "    return await createImageBitmap(scratchCanvas);",
    "  }",
    "  // 使用双 macrotask 等待 React DOM 提交，避免隐藏跨源 iframe 内 requestAnimationFrame 被浏览器节流到 1 Hz。",
    "  function waitDomCommit() {",
    "    return new Promise((resolve) => setTimeout(() => setTimeout(resolve, 0), 0));",
    "  }",
    "  async function init() {",
    "    try {",
    "      await Promise.all((cfg.fonts || []).map(async (f) => {",
    "        try {",
    '          const face = new FontFace(f.family, "url(" + JSON.stringify(f.dataUrl) + ")", { weight: f.weight, style: f.style });',
    "          document.fonts.add(await face.load());",
    "        } catch {}",
    "      }));",
    `      runtime = (${escapedBundle});`,
    '      root = runtime.createRoot(document.getElementById("root"));',
    "      renderPlayer(mountedFrames, 0);",
    "      await waitDomCommit();",
    '      post({ type: "imv-sandbox-ready" });',
    "    } catch (err) {",
    '      post({ type: "imv-sandbox-error", error: String(err) });',
    "    }",
    "  }",
    "  let chain = Promise.resolve();",
    '  window.addEventListener("message", (event) => {',
    "    if (event.source !== window.parent || !event.data || event.data.channel !== channel) return;",
    '    if (event.data.type !== "imv-sandbox-render-frame") return;',
    "    const { requestId, frame, targetFrames, values } = event.data;",
    "    chain = chain.then(async () => {",
    "      try {",
    "        const nextValuesKey = values !== undefined ? JSON.stringify(values) : currentValuesKey;",
    "        const nextFrames = typeof targetFrames === 'number' && targetFrames > 0 ? targetFrames : mountedFrames;",
    "        if (nextFrames !== mountedFrames || nextValuesKey !== currentValuesKey) {",
    "          renderPlayer(nextFrames, frame, values !== undefined ? values : currentValues);",
    "        } else if (playerHandle) {",
    "          playerHandle.pause();",
    "          playerHandle.seekTo(frame);",
    "        }",
    "        await waitDomCommit();",
    "        const bitmap = await rasterizeRoot();",
    '        post({ type: "imv-sandbox-frame", requestId, bitmap }, [bitmap]);',
    "      } catch (err) {",
    '        post({ type: "imv-sandbox-error", requestId, error: String(err) });',
    "      }",
    "    });",
    "  });",
    "  void init();",
    "})();",
    "</script></body></html>",
  ].join("\n");
}

/** 拉取云端模板目录（GET /template）。 */
export async function fetchCloudTemplateList(baseUrl: string): Promise<CloudTemplateSummary[]> {
  const res = await fetch(`${baseUrl}/template`);
  if (!res.ok) throw new Error(`拉取 /template 失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { templates?: CloudTemplateSummary[] };
  return Array.isArray(data.templates) ? data.templates : [];
}

/** 拉取指定云端模板详情并按服务端规则筛选有效 Remotion 轨道对应的预览包数据（不在宿主执行脚本）。 */
export async function loadCloudTemplateBundle(
  baseUrl: string,
  templateId: string,
  log: (line: string) => void,
): Promise<LoadedCloudTemplate> {
  const detailRes = await fetch(`${baseUrl}/template/${encodeURIComponent(templateId)}`);
  if (!detailRes.ok) throw new Error(`拉取模板详情失败（HTTP ${detailRes.status}）`);
  const detailJson = (await detailRes.json()) as {
    template?: {
      name?: string;
      transitionEnabled?: boolean;
      tracks?: { tracks?: RawTemplateTrack[] };
    };
  };
  const tpl = detailJson.template;
  const activePlans = selectActiveRemotionTracks({
    transitionEnabled: tpl?.transitionEnabled,
    tracks: tpl?.tracks?.tracks ?? [],
  });
  if (activePlans.length === 0) {
    throw new Error("该云端模板不包含可端侧渲染的 Remotion 轨道");
  }

  const loadedTracks: LoadedCloudTrack[] = [];
  for (const plan of activePlans) {
    const { track, textTarget, language, startSeconds, startPercent, durationSeconds } = plan;
    const spriteId = track.spriteId!;
    log(`拉取 Remotion Sprite: ${spriteId} (${textTarget}/${language})`);
    const previewRes = await fetch(`${baseUrl}/api/sprites/${encodeURIComponent(spriteId)}/preview`);
    if (!previewRes.ok) throw new Error(`拉取 Sprite ${spriteId} 预览失败（HTTP ${previewRes.status}）`);
    const parsed = parsePreviewBundle(await previewRes.text());
    const editor = track.editor?.remotion;
    const mergedValues = mergeValues(parsed.config, editor?.parameters ?? []);
    if (editor?.fixedText !== undefined) {
      const starts = parsed.config.lineStartFrames;
      Object.assign(mergedValues, fixedTextValues(editor.fixedText, editor.fixedTextEn, Array.isArray(starts) ? starts.length : 1));
    }
    const fonts = await fetchInlinedFonts(baseUrl, mergedValues, parsed.fonts, log);
    loadedTracks.push({
      id: track.id,
      spriteId,
      textTarget,
      language,
      // 服务端发布契约固定文本字效使用 text / keywords 字段（旧版兼容 0_text，由 applyRequestedText 兜底）。
      textProp: textTarget === "title" || textTarget === "subtitle" ? "text" : undefined,
      keywordsProp: textTarget === "title" || textTarget === "subtitle" ? "keywords" : undefined,
      startSeconds,
      startPercent,
      durationSeconds,
      width: parsed.composition.width,
      height: parsed.composition.height,
      fps: parsed.composition.fps,
      nativeDurationInFrames: parsed.composition.duration_in_frames,
      values: mergedValues,
      transform: track.editor?.remotion?.transform ?? {},
      hostRaw: parsed.hostRaw,
      patchedBundleJs: parsed.patchedBundleJs,
      fonts,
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

/** 单个云端 Sprite 隔离图层：通过 Portal 在 document.body 挂载无同源 sandbox iframe（规避 web-renderer 的 visibility:hidden 节流），使用上下文 Hook 同步逐帧像素。 */
function CloudSpriteLayer({ track, loopToFill }: { track: LoadedCloudTrack; loopToFill: boolean }) {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const { isRendering } = useRemotionEnvironment();
  const { delayRender, continueRender, cancelRender } = useDelayRender();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const requestSeqRef = useRef(0);
  const readyRef = useRef(false);
  const readyWaitersRef = useRef<Array<() => void>>([]);
  const pendingRef = useRef(
    new Map<number, { resolve: (bitmap: ImageBitmap) => void; reject: (err: Error) => void }>(),
  );

  const { visible, localFrame, targetInnerFrames, activeText } = resolveTrackCueFrame({
    frame,
    compositionFps: fps,
    compositionDurationInFrames: durationInFrames,
    track,
    loopToFill,
  });

  // 同一分镜字幕轨跨镜切词时保持沙箱 iframe 常驻，不因单镜文案切换重建整个 iframe。
  const channel = useMemo(() => crypto.randomUUID(), [track, loopToFill]);
  const sandboxHtml = useMemo(
    () => buildTrackSandboxHtml(track, channel, durationInFrames, loopToFill),
    [track, channel, durationInFrames, loopToFill],
  );
  const activeValues = useMemo(
    () =>
      activeText !== null
        ? applyRequestedText({ ...track, subtitleCues: undefined }, { subtitle: activeText }).values
        : undefined,
    [track, activeText],
  );

  // 严格校验消息来源为当前沙箱 iframe 且匹配随机通道 ID。
  useEffect(() => {
    readyRef.current = false;
    function onMessage(event: MessageEvent) {
      const targetWindow = iframeRef.current?.contentWindow;
      if (!targetWindow || event.source !== targetWindow || event.data?.channel !== channel) return;
      if (event.data.type === "imv-sandbox-ready") {
        readyRef.current = true;
        const waiters = readyWaitersRef.current.splice(0);
        for (const resolve of waiters) resolve();
        return;
      }
      if (event.data.type === "imv-sandbox-frame" && typeof event.data.requestId === "number") {
        const entry = pendingRef.current.get(event.data.requestId);
        if (!entry) {
          if (event.data.bitmap && typeof event.data.bitmap.close === "function") event.data.bitmap.close();
          return;
        }
        pendingRef.current.delete(event.data.requestId);
        entry.resolve(event.data.bitmap as ImageBitmap);
        return;
      }
      if (event.data.type === "imv-sandbox-error") {
        const err = new Error(String(event.data.error ?? "沙箱渲染失败"));
        if (typeof event.data.requestId === "number") {
          const entry = pendingRef.current.get(event.data.requestId);
          if (entry) {
            pendingRef.current.delete(event.data.requestId);
            entry.reject(err);
          }
        }
      }
    }
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      readyRef.current = false;
      readyWaitersRef.current.splice(0);
      for (const entry of pendingRef.current.values()) entry.reject(new Error("沙箱已卸载"));
      pendingRef.current.clear();
    };
  }, [channel]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!visible) {
      if (ctx) ctx.clearRect(0, 0, track.width, track.height);
      return;
    }

    let cancelled = false;
    const handle = isRendering ? delayRender(`sandbox-sprite-${track.id}-${localFrame}`) : null;
    let settled = false;
    const finishRender = () => {
      if (settled || handle === null) return;
      settled = true;
      continueRender(handle);
    };

    const requestId = ++requestSeqRef.current;
    let timer: number | undefined;
    let readyTimer: number | undefined;
    let readyWaiter: (() => void) | undefined;

    async function drawFrame() {
      try {
        if (!readyRef.current) {
          await new Promise<void>((resolve, reject) => {
            readyTimer = window.setTimeout(() => reject(new Error("沙箱初始化超时")), READY_TIMEOUT_MS);
            readyWaiter = () => {
              if (readyTimer !== undefined) window.clearTimeout(readyTimer);
              resolve();
            };
            readyWaitersRef.current.push(readyWaiter);
          });
        }
        if (cancelled) return;
        const targetWindow = iframeRef.current?.contentWindow;
        if (!targetWindow) throw new Error("沙箱 iframe 未就绪");

        const bitmap = await new Promise<ImageBitmap>((resolve, reject) => {
          timer = window.setTimeout(() => {
            pendingRef.current.delete(requestId);
            reject(new Error("沙箱单帧渲染超时"));
          }, FRAME_TIMEOUT_MS);
          pendingRef.current.set(requestId, {
            resolve: (bmp) => {
              if (timer !== undefined) window.clearTimeout(timer);
              resolve(bmp);
            },
            reject: (err) => {
              if (timer !== undefined) window.clearTimeout(timer);
              reject(err);
            },
          });
          targetWindow.postMessage(
            {
              type: "imv-sandbox-render-frame",
              channel,
              requestId,
              frame: localFrame,
              targetFrames: targetInnerFrames,
              ...(activeValues !== undefined ? { values: activeValues } : {}),
            },
            "*",
          );
        });
        if (cancelled) {
          bitmap.close();
          return;
        }
        if (ctx) {
          ctx.clearRect(0, 0, track.width, track.height);
          ctx.drawImage(bitmap, 0, 0, track.width, track.height);
        }
        bitmap.close();
        finishRender();
      } catch (error) {
        if (cancelled) return;
        if (isRendering && !settled) {
          // 导出阶段沙箱超时或绘制异常必须中止导出并报错，绝不静默输出空白透明帧。
          settled = true;
          cancelRender(error instanceof Error ? error : new Error(String(error)));
        }
      }
    }

    void drawFrame();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      if (readyTimer !== undefined) window.clearTimeout(readyTimer);
      if (readyWaiter) {
        const idx = readyWaitersRef.current.indexOf(readyWaiter);
        if (idx >= 0) readyWaitersRef.current.splice(idx, 1);
      }
      pendingRef.current.delete(requestId);
      finishRender();
    };
  }, [
    frame,
    localFrame,
    visible,
    isRendering,
    channel,
    targetInnerFrames,
    track.id,
    track.width,
    track.height,
    activeValues,
    delayRender,
    continueRender,
    cancelRender,
  ]);

  // 通过 Portal 将沙箱 iframe 挂载在 document.body 下并显式 visibility:visible，避免被 web-renderer 的 visibility:hidden 容器节流。
  const sandboxIframe = (
    <iframe
      ref={iframeRef}
      title={`隔离预览沙箱：${track.spriteId}`}
      sandbox="allow-scripts"
      srcDoc={sandboxHtml}
      aria-hidden="true"
      tabIndex={-1}
      style={{
        position: "fixed",
        left: 0,
        top: 0,
        width: track.width,
        height: track.height,
        border: 0,
        opacity: 0,
        visibility: "visible",
        zIndex: -1,
        pointerEvents: "none",
      }}
    />
  );

  return (
    <>
      {typeof document !== "undefined" ? createPortal(sandboxIframe, document.body) : sandboxIframe}
      <canvas
        ref={canvasRef}
        width={track.width}
        height={track.height}
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          visibility: visible ? "visible" : "hidden",
        }}
      />
    </>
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
