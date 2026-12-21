/** 上下蒙版的配置、整数像素几何与纯色/渐变/图片 PNG；SDK 与基础预览复用同一绘制。 */
/** 蒙版的编辑器对象 ID；冒号不在持久化轨道 ID 的字符范围内，避免选择和删除串到真实轨道。 */
export const FRAME_MASK_OBJECT_ID = "mask:frame";

/** 渐变不改变透明度；range 为完成起始色到结束色过渡所占的栏高百分比。 */
export interface FrameMaskGradient { enabled: boolean; endColor: string; direction: "up" | "down"; range: number }
/** 选区使用转正后的原图像素，适配方式用于栏高或成片比例变化后的等比显示。 */
export interface FrameMaskCrop { x: number; y: number; width: number; height: number }
export type FrameMaskImageFit = "cover" | "contain";
/** 单栏贴住画布边缘；非空 imageId 优先，其他情况按 gradient 或 color 绘制。 */
export interface FrameMaskBar { enabled: boolean; height: number; color: string; gradient?: FrameMaskGradient; imageId?: string; imageFit?: FrameMaskImageFit }
/** 上下栏独立设置，停用时保留样式。 */
export interface FrameMask { top: FrameMaskBar; bottom: FrameMaskBar }

/** 首次选择按参考视频比例启用两栏，每个模板持有独立配置。 */
export function newFrameMask(): FrameMask {
  return {
    top: { enabled: true, height: 18.4, color: "#0E2C42" },
    bottom: { enabled: true, height: 16.6, color: "#0E2C42" },
  };
}

/** 在模板通信边界校验；内部编辑与渲染直接使用类型化配置。 */
export function validateFrameMask(mask: FrameMask): FrameMask {
  for (const bar of [mask.top, mask.bottom]) {
    if (!bar || typeof bar.enabled !== "boolean" || typeof bar.height !== "number" || !Number.isFinite(bar.height) || bar.height < 0 || bar.height > 50 || !/^#[0-9a-f]{6}$/i.test(bar.color))
      throw new Error("蒙版须设置独立开关、0～50% 的高度和六位十六进制颜色");
    const gradient = bar.gradient;
    if (bar.imageId !== undefined && (typeof bar.imageId !== "string" || !/^(?:[a-f0-9]{64})?$/.test(bar.imageId)))
      throw new Error("蒙版图片引用无效，请重新上传");
    if (bar.imageFit !== undefined && bar.imageFit !== "cover" && bar.imageFit !== "contain")
      throw new Error("蒙版图片显示方式无效");
    if (gradient !== undefined && (!gradient || typeof gradient.enabled !== "boolean" || !/^#[0-9a-f]{6}$/i.test(gradient.endColor) || !["up", "down"].includes(gradient.direction) || !Number.isInteger(gradient.range) || gradient.range < 1 || gradient.range > 100))
      throw new Error("蒙版渐变须设置开关、六位十六进制结束色、上下方向和 1～100% 的整数范围");
  }
  return mask;
}

/** 百分比先四舍五入到成片像素，与 Python 合成保持相同边界。 */
export function frameMaskBarHeight(percent: number, canvasHeight: number) {
  return Math.round(canvasHeight * percent / 100);
}

/** 只有启用且非零的栏参与预览与图片加载。 */
export function frameMaskRects(mask: FrameMask | undefined, height: number) {
  return (["top", "bottom"] as const).flatMap((edge) => {
    const bar = mask?.[edge];
    if (!bar?.enabled) return [];
    const size = frameMaskBarHeight(bar.height, height);
    return size > 0 ? [{ edge, y: edge === "top" ? 0 : height - size, height: size,
      color: bar.color, gradient: bar.gradient, imageId: bar.imageId, imageFit: bar.imageFit }] : [];
  });
}

/** 在原图内取与栏宽高比一致的最大选区，缩放以选区中心为锚点，上传边界取整并限制在图内。 */
export function maskCrop(width: number, height: number, ratio: number, zoom: number, center: { x: number; y: number }): FrameMaskCrop {
  const w = Math.max(1, Math.round(Math.min(width, height * ratio) / zoom));
  const h = Math.max(1, Math.round(Math.min(height, width / ratio) / zoom));
  return {
    x: Math.max(0, Math.min(width - w, Math.round(center.x - w / 2))),
    y: Math.max(0, Math.min(height - h, Math.round(center.y - h / 2))),
    width: w, height: h,
  };
}

/** 选区画布与上传后的 PNG 共用单栏绘制，居中及取整规则与 Pillow 一致。 */
export function drawMaskImage(context: CanvasRenderingContext2D, image: HTMLImageElement | HTMLCanvasElement,
  { width, height, y, imageFit }: { width: number; height: number; y: number; imageFit?: FrameMaskImageFit }) {
  const sourceWidth = "naturalWidth" in image ? image.naturalWidth : image.width;
  const sourceHeight = "naturalHeight" in image ? image.naturalHeight : image.height;
  if (imageFit === "cover") {
    const scale = Math.max(width / sourceWidth, height / sourceHeight);
    const w = width / scale, h = height / scale;
    context.drawImage(image, (sourceWidth - w) / 2, (sourceHeight - h) / 2, w, h, 0, y, width, height);
  } else if (imageFit === "contain") {
    const scale = Math.min(width / sourceWidth, height / sourceHeight);
    const w = Math.max(1, Math.round(sourceWidth * scale)), h = Math.max(1, Math.round(sourceHeight * scale));
    context.drawImage(image, 0, 0, sourceWidth, sourceHeight, Math.floor((width - w) / 2), y + Math.floor((height - h) / 2), w, h);
  } else {
    // 历史模板和冻结任务没有 imageFit，保留原来的布局。
    context.drawImage(image, 0, y, width, height);
  }
}

/** 生成透明背景 PNG；图片保留 Alpha，渐变按 sRGB 通道逐行插值并四舍五入。 */
export function frameMaskImage(mask: FrameMask | undefined, width: number, height: number, images: ReadonlyMap<string, HTMLImageElement> = new Map()): string | undefined {
  const rects = frameMaskRects(mask, height);
  if (!rects.length) return undefined;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法生成蒙版预览");
  for (const rect of rects) {
    if (rect.imageId) {
      const image = images.get(rect.imageId);
      if (!image) throw new Error("蒙版图片尚未读取，请重试预览");
      drawMaskImage(context, image, { width, height: rect.height, y: rect.y, imageFit: rect.imageFit });
      continue;
    }
    const gradient = rect.gradient;
    if (!gradient?.enabled) {
      context.fillStyle = rect.color;
      context.fillRect(0, rect.y, width, rect.height);
      continue;
    }
    const start = [1, 3, 5].map((i) => parseInt(rect.color.slice(i, i + 2), 16));
    const end = [1, 3, 5].map((i) => parseInt(gradient.endColor.slice(i, i + 2), 16));
    for (let row = 0; row < rect.height; row++) {
      const distance = gradient.direction === "down" ? row : rect.height - 1 - row;
      const t = Math.min(1, distance / (Math.max(1, rect.height - 1) * gradient.range / 100));
      context.fillStyle = `rgb(${start.map((value, i) => Math.round(value + (end[i] - value) * t)).join(",")})`;
      context.fillRect(0, rect.y + row, width, 1);
    }
  }
  return canvas.toDataURL("image/png");
}
