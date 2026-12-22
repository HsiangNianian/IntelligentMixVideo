/** 端侧透明叠加层编码预设与云端 overlayUrl 合成请求构造；统一强制内存输出与高码率描边配置。 */
import type {
  WebRendererContainer,
  WebRendererHardwareAcceleration,
  WebRendererVideoCodec,
} from "@remotion/web-renderer";

/** 支持的端侧透明叠加与对照输出格式。 */
export interface OutputFormatPreset {
  id: "webm-vp9" | "webm-vp8" | "mp4-h264";
  label: string;
  container: WebRendererContainer;
  videoCodec: WebRendererVideoCodec;
  transparent: boolean;
  ext: string;
  mimeType: string;
}

/** 端侧输出格式预设：默认采用与 IMS 兼容的透明 VP9+Alpha WebM。 */
export const OUTPUT_FORMATS: OutputFormatPreset[] = [
  {
    id: "webm-vp9",
    label: "透明 WebM (VP9+Alpha)",
    container: "webm",
    videoCodec: "vp9",
    transparent: true,
    ext: "webm",
    mimeType: "video/webm",
  },
  {
    id: "webm-vp8",
    label: "透明 WebM (VP8+Alpha)",
    container: "webm",
    videoCodec: "vp8",
    transparent: true,
    ext: "webm",
    mimeType: "video/webm",
  },
  {
    id: "mp4-h264",
    label: "不透明 MP4 (H.264 对照)",
    container: "mp4",
    videoCodec: "h264",
    transparent: false,
    ext: "mp4",
    mimeType: "video/mp4",
  },
];

/** VP9/VP8 端侧数值码率预设（单位 bps）：默认 3 Mbps，消除低码率下细描边文字压缩伪影。 */
export interface BitratePreset {
  bps: number;
  label: string;
}

export const BITRATE_PRESETS: BitratePreset[] = [
  { bps: 1_500_000, label: "1.5 Mbps (轻量)" },
  { bps: 3_000_000, label: "3 Mbps (推荐·高清描边)" },
  { bps: 5_000_000, label: "5 Mbps (超清)" },
];

export const DEFAULT_OVERLAY_BITRATE = 3_000_000;

export interface ResolutionPreset {
  id: string;
  label: string;
  width: number;
  height: number;
}

export const RESOLUTION_PRESETS: ResolutionPreset[] = [
  { id: "1080p-v", label: "1080×1920 (竖屏)", width: 1080, height: 1920 },
  { id: "720p-v", label: "720×1280 (竖屏)", width: 720, height: 1280 },
  { id: "720p-h", label: "1280×720 (横屏)", width: 1280, height: 720 },
];

export const DURATION_PRESETS = [
  { value: 5, label: "5s" },
  { value: 15, label: "15s" },
  { value: 30, label: "30s" },
  { value: 60, label: "60s" },
] as const;

export const HW_MODES: { value: WebRendererHardwareAcceleration; label: string }[] = [
  { value: "no-preference", label: "自动" },
  { value: "prefer-hardware", label: "优先硬编" },
  { value: "prefer-software", label: "优先软编" },
];

/** 构造传给 canRenderMediaOnWeb / renderMediaOnWeb 的编码参数，固定使用 arraybuffer 规避 Android OPFS 命名限制。 */
export function buildWebRenderOptions(params: {
  format: OutputFormatPreset;
  width: number;
  height: number;
  bitrateBps: number;
  hardwareAcceleration: WebRendererHardwareAcceleration;
}) {
  return {
    container: params.format.container,
    videoCodec: params.format.videoCodec,
    transparent: params.format.transparent,
    width: params.width,
    height: params.height,
    muted: true as const,
    videoBitrate: params.bitrateBps,
    hardwareAcceleration: params.hardwareAcceleration,
    outputTarget: "arraybuffer" as const,
  };
}

export interface OverlayMaterialInput {
  fileUrl: string;
  type: "video" | "image";
}

export interface OverlayCompositionInput {
  requestId?: string;
  styleId: string;
  overlayUrl: string;
  materialUrl?: string;
  materialType?: "video" | "image";
  materials?: OverlayMaterialInput[];
  shotDurations?: number[];
  durationSeconds: number;
  title?: string;
  audioUrl?: string;
  copy?: string;
}

/** 校验并构造携带 overlayUrl、排好序素材列表及可选配音/幂等键的 IMS 合成请求体。 */
export function buildOverlayCompositionPayload(input: OverlayCompositionInput): Record<string, unknown> {
  const styleId = input.styleId.trim();
  const overlayUrl = input.overlayUrl.trim();
  if (!styleId) throw new Error("请先选择云端模板（styleId）");
  if (!/^https?:\/\/\S+$/i.test(overlayUrl)) throw new Error("请填写有效的公网透明叠加视频地址（overlayUrl）");

  const resolvedMaterials: OverlayMaterialInput[] =
    input.materials && input.materials.length > 0
      ? input.materials.map((item) => ({ fileUrl: item.fileUrl.trim(), type: item.type }))
      : input.materialUrl
        ? [{ fileUrl: input.materialUrl.trim(), type: input.materialType ?? "video" }]
        : [];
  if (resolvedMaterials.length === 0 || resolvedMaterials.some((item) => !/^https?:\/\/\S+$/i.test(item.fileUrl))) {
    throw new Error("请填写有效的底片素材地址（materialUrl）");
  }

  const audioUrl = input.audioUrl?.trim();
  if (audioUrl && !/^https:\/\/\S+$/i.test(audioUrl)) {
    throw new Error("配音地址（audioUrl）必须是 HTTPS 公网直链");
  }
  if (!audioUrl && (!Number.isFinite(input.durationSeconds) || input.durationSeconds <= 0)) {
    throw new Error("成片时长必须为正数");
  }

  const title = input.title?.trim();
  const copy = input.copy?.trim();
  const requestId = input.requestId?.trim();
  const processRules = {
    ...(!audioUrl ? { videoDuration: input.durationSeconds } : {}),
    ...(input.shotDurations ? { shotDurations: input.shotDurations } : {}),
  };
  return {
    ...(requestId ? { requestId } : {}),
    styleId,
    overlayUrl,
    ...(title ? { title } : {}),
    ...(audioUrl ? { audioUrl, ...(copy ? { copy } : {}) } : {}),
    ...(!audioUrl || input.shotDurations ? { processRules } : {}),
    materials: resolvedMaterials,
    packRules: { backgroundMusic: { audioSwitch: false } },
  };
}
