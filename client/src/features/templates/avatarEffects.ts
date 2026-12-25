/** 数字人圆形蒙版与抠像配置；圆心由每次合成检测，窗口位置复用同屏配置。 */
export interface AvatarEffects {
  openingEnabled: boolean;
  openingStart: number;
  openingDuration: number;
  circleScale: number;
  feather: number;
  removeBackground: boolean;
}

/** 旧模板从第 0 秒开始显示，新草稿默认关闭圆形蒙版和抠像。 */
export function defaultAvatarEffects(): AvatarEffects {
  return { openingEnabled: false, openingStart: 0, openingDuration: 2, circleScale: 1.6, feather: 0.02, removeBackground: false };
}

/** 保存边界校验，显式 false 和零羽化不能被默认值覆盖。 */
export function validateAvatarEffects(value: AvatarEffects): void {
  if (typeof value.openingEnabled !== "boolean" || typeof value.removeBackground !== "boolean") throw new Error("数字人效果开关无效");
  if (!Number.isFinite(value.openingStart) || value.openingStart < 0) throw new Error("圆形蒙版开始时间须为非负秒数");
  for (const [key, min, max] of [["openingDuration", 0.1, 300], ["circleScale", 1, 3], ["feather", 0, 0.2]] as const)
    if (!Number.isFinite(value[key]) || value[key] < min || value[key] > max) throw new Error("持续时间须为 0.1～300 秒，圆形留量为 1～3 倍，羽化为 0～0.2");
}
