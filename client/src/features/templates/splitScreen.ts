/** 同屏布局的默认值、保存校验及预览几何；与服务端 template/split_screen.py 使用相同单位。 */
import { apiBase } from "@/lib/api-base";

/** 冒号不属于业务轨道 ID 的字符集，保证布局选中目标与用户轨道分离。 */
export const CIRCLE_AVATAR_OBJECT_ID = "layout:circle-avatar";

export interface ScreenPoint { x: number; y: number }
export interface ScreenWindow extends ScreenPoint {
  width: number;
  height: number;
  fit: "Contain" | "Cover";
  radius: number;
  borderWidth: number;
  borderColor: string;
}
/** 时间以成片秒数为准，省略持续时间表示显示到片尾。 */
export interface CircleAvatar {
  start: number;
  duration?: number;
  borderWidth: number;
  borderColor: string;
}

/** 旧模板没有独立头像设置，沿用全部素材时段且不绘制描边。 */
export const defaultCircleAvatar: CircleAvatar = { start: 0, borderWidth: 0, borderColor: "#FFFFFF" };

export interface SplitScreen {
  enabled: boolean;
  layout: "split" | "overlay" | "circle";
  backgroundColor: string;
  material: ScreenWindow;
  avatar: ScreenWindow;
  circleAvatar?: CircleAvatar;
  subtitle: ScreenPoint;
  subtitleEn: ScreenPoint;
}

/** 每份草稿持有独立同屏配置；数字人预览来源另存于 avatar_preview。 */
export function defaultSplitScreen(): SplitScreen {
  return {
    enabled: false, layout: "split", backgroundColor: "#000000",
    material: { x: 8, y: 12, width: 84, height: 48, fit: "Contain", radius: 0, borderWidth: 0, borderColor: "#FFFFFF" },
    avatar: { x: 35, y: 68, width: 30, height: 21, fit: "Contain", radius: 30, borderWidth: 6, borderColor: "#FFFFFF" },
    subtitle: { x: 50, y: 62 }, subtitleEn: { x: 50, y: 65.5 },
  };
}

/** 窗口短边的一半，按 1080 × 1920 画布换算圆角和描边的像素上限。 */
export function windowRadius(window: ScreenWindow) {
  return Math.min(window.width * 10.8, window.height * 19.2) / 2;
}

/** 保存边界一次校验；编辑中的无效输入不替换当前有效布局。 */
export function validateSplitScreen(value: SplitScreen): void {
  const color = (text: string) => /^#[0-9a-f]{6}$/i.test(text);
  if (typeof value.enabled !== "boolean" || !color(value.backgroundColor)) throw new Error("同屏开关或背景色无效");
  if (!["split", "overlay", "circle"].includes(value.layout)) throw new Error("同屏布局类型无效");
  const circle = value.circleAvatar;
  if (circle) {
    if (!Number.isFinite(circle.start) || circle.start < 0 || (circle.duration !== undefined && (!Number.isFinite(circle.duration) || circle.duration < 0.1)))
      throw new Error("头像开始时间须为非负秒数，持续时间至少为 0.1 秒或留空到片尾");
    const limit = windowRadius(value.avatar);
    if (!Number.isFinite(circle.borderWidth) || circle.borderWidth < 0 || (value.layout === "circle" && circle.borderWidth > limit) || !color(circle.borderColor))
      throw new Error("头像描边宽度须在零和圆形半径之间，颜色须为六位十六进制色值");
  }
  for (const point of [value.subtitle, value.subtitleEn, value.material, value.avatar])
    if (![point.x, point.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 100)) throw new Error("同屏坐标必须在 0～100% 之间");
  for (const window of [value.material, value.avatar]) {
    if (![window.width, window.height].every((n) => Number.isFinite(n) && n > 0 && n <= 100)
      || window.x + window.width > 100 || window.y + window.height > 100) throw new Error("同屏窗口必须完整位于画布内");
    const limit = windowRadius(window);
    if (![window.radius, window.borderWidth].every((n) => Number.isFinite(n) && n >= 0 && n <= limit)
      || !color(window.borderColor) || !["Contain", "Cover"].includes(window.fit)) throw new Error("同屏圆角、边框或显示方式无效");
  }
}

/** SDK 和基础播放器共用摆放几何；圆形取景另由 avatarPreview 计算，成片由服务端定位头部。 */
export function previewRect(layout: SplitScreen, role: "material" | "avatar", source: { width: number; height: number }) {
  const borderColor = layout[role].borderColor;
  if (role === "material" && layout.layout !== "split") return { x: 0, y: 0, width: 1080, height: 1920, radius: 0, border: 0, borderColor };
  if (role === "avatar" && layout.layout === "circle") {
    const rect = screenRect({ ...layout.avatar, fit: "Contain" }, { width: 1, height: 1 });
    const circle = layout.circleAvatar ?? defaultCircleAvatar;
    return { ...rect, radius: rect.width / 2, border: Math.min(rect.width / 2, circle.borderWidth), borderColor: circle.borderColor };
  }
  const rect = screenRect(layout.layout === "overlay" ? { ...layout[role], fit: "Contain" } : layout[role], source);
  return layout.layout === "overlay" ? { ...rect, radius: 0, border: 0, borderColor } : { ...rect, borderColor };
}

/** 完整显示按源比例居中缩进窗口；圆角和内边框围住实际可见画面，留白属于画布背景。 */
export function screenRect(window: ScreenWindow, source: { width: number; height: number }, canvas = { width: 1080, height: 1920 }) {
  let x = window.x * canvas.width / 100, y = window.y * canvas.height / 100;
  let width = window.width * canvas.width / 100, height = window.height * canvas.height / 100;
  if (window.fit === "Contain") {
    const scale = Math.min(width / source.width, height / source.height);
    x += (width - source.width * scale) / 2; y += (height - source.height * scale) / 2;
    width = source.width * scale; height = source.height * scale;
  }
  const factor = Math.min(canvas.width / 1080, canvas.height / 1920);
  const w = Math.max(2, Math.round(width)), h = Math.max(2, Math.round(height));
  return { x: Math.round(x), y: Math.round(y), width: w, height: h,
    radius: Math.min(window.radius * factor, w / 2, h / 2), border: Math.min(window.borderWidth * factor, w / 2, h / 2) };
}

/** 预览装饰图片与云端 PNG 使用相同的内描边几何；SVG 只含校验后的数值和颜色。 */
export function borderSvg(rect: ReturnType<typeof screenRect>, color: string): string {
  const { width: w, height: h, radius: r, border: b } = rect;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><mask id="ring"><rect width="${w}" height="${h}" rx="${r}" fill="white"/><rect x="${b}" y="${b}" width="${Math.max(0, w - 2 * b)}" height="${Math.max(0, h - 2 * b)}" rx="${Math.max(0, r - b)}" fill="black"/></mask></defs><rect width="${w}" height="${h}" fill="${color}" mask="url(#ring)"/></svg>`)}`;
}

/** 角色只影响布局示例，选中数字人的原片段用另一个视频展示素材，不重排预览总时长。 */
export function previewMaterial(source: number, avatar: number): number {
  return source === avatar ? (avatar + 1) % 3 : source;
}

/** SDK 5.2.2 用独立黑白视频做裁切；源时长只决定单帧的持续时间，不上传或重编码源视频。 */
export function previewMaskUrl(rect: ReturnType<typeof screenRect>, source: { width: number; height: number; duration: number }): string {
  const query = new URLSearchParams(Object.entries({ width: source.width, height: source.height,
    box_width: rect.width, box_height: rect.height, radius: rect.radius, seconds: Math.ceil(source.duration) + 1,
  }).map(([key, value]) => [key, String(value)]));
  return `${apiBase()}/template/preview-mask?${query}`;
}
