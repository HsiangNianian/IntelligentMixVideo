/** 同屏布局编辑：位置用画布百分比，圆角和内边框用 1080×1920 基准像素。 */
import { useId, useRef, type ReactNode } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { AvatarNumberInput } from "./AvatarEffectsEditor";
import { defaultCircleAvatar, defaultSplitScreen, windowRadius, type CircleAvatar, type SplitScreen, type ScreenWindow } from "./splitScreen";

/** 参数直接保存在草稿；原生表单和保存入口共同阻止无效值提交。 */
export function SplitScreenEditor({ value, disabled = false, removeBackground = false, onChange, onRemoveBackgroundChange, children }: {
  value?: SplitScreen; disabled?: boolean; removeBackground?: boolean; onChange: (value: SplitScreen) => void;
  onRemoveBackgroundChange?: (enabled: boolean) => void; children?: ReactNode;
}) {
  const id = useId();
  const ringInput = useRef<HTMLInputElement>(null);
  const layout = value ?? defaultSplitScreen();
  // 弹层在 fieldset 外，禁用触发器的同时重置展开状态，关闭失焦保存前已打开的菜单。
  const selectDisabled = disabled || !layout.enabled;
  const selectKey = selectDisabled ? "locked" : "enabled";
  const circle = layout.circleAvatar ?? defaultCircleAvatar;
  /** 仅更新头像设置，保留分区边框及独立的黑底圆形蒙版。 */
  const updateCircle = (patch: Partial<CircleAvatar>) => onChange({ ...layout, circleAvatar: { ...circle, ...patch } });
  /** 位置和大小相互限制，尺寸暂时为空时不把 NaN 传给原生输入框。 */
  const number = (label: string, value: number, onChange: (n: number) => void, max = 100, min = 0) => <label className="space-y-1 text-xs">{label}<Input aria-label={label} type="number" min={min} max={Number.isFinite(max) ? max : undefined} step="any" required value={Number.isNaN(value) ? "" : value} onChange={(event) => onChange(event.target.valueAsNumber)} /></label>;
  /** 分区边框和圆形描边使用各自样式，共用画布百分比窗口。 */
  const window = (role: "material" | "avatar", label: string) => {
    const w = layout[role];
    const circular = layout.layout === "circle" && role === "avatar";
    /** 放大窗口使暂存的描边重新合法时，一次更新尺寸和描边，让保存、预览和撤销使用同一份值。 */
    const update = (change: Partial<ScreenWindow>) => {
      const next = { ...w, ...change };
      const borderWidth = ringInput.current?.valueAsNumber;
      if (circular && ("width" in change || "height" in change) && borderWidth !== undefined
        && borderWidth !== circle.borderWidth && borderWidth >= 0 && borderWidth <= windowRadius(next)) {
        onChange({ ...layout, avatar: next, circleAvatar: { ...circle, borderWidth } });
      } else onChange({ ...layout, [role]: next });
    };
    const rectangular = layout.layout === "split" && !(role === "avatar" && removeBackground);
    const borderColor = circular ? circle.borderColor : w.borderColor;
    const limit = windowRadius(w);
    return <fieldset className="space-y-2"><legend className="mb-2 text-xs font-semibold">{label}</legend><div className="grid grid-cols-2 gap-2">
      {number(`${label}X %`, w.x, (x) => update({ x }), 100 - w.width)}
      {number(`${label}Y %`, w.y, (y) => update({ y }), 100 - w.height)}
      {number(`${label}宽度 %`, w.width, (width) => update({ width }), 100 - w.x, 0.1)}
      {number(`${label}高度 %`, w.height, (height) => update({ height }), 100 - w.y, 0.1)}
      {circular && <AvatarNumberInput ref={ringInput} label="头像描边宽度（px）" min={0} max={Number.isFinite(limit) ? limit : undefined} step="any" value={circle.borderWidth} onChange={(borderWidth) => updateCircle({ borderWidth })} />}
      {rectangular && <>
        {number(`${label}圆角 px`, w.radius, (radius) => update({ radius }), limit)}
        {number(`${label}边框 px`, w.borderWidth, (borderWidth) => update({ borderWidth }), limit)}
      </>}
      {(circular || rectangular) && <div className="space-y-1 text-xs">
        <Label htmlFor={`${id}-${role}-border-color`} className="text-xs font-normal">{circular ? "头像描边颜色" : "边框颜色"}</Label>
        <div className="flex items-center gap-2">
          <input id={`${id}-${role}-border-color`} aria-label={circular ? "头像描边颜色" : `${label}边框颜色`} type="color" value={borderColor} onChange={(event) => (circular ? updateCircle : update)({ borderColor: event.target.value })}
            className="h-8 w-11 shrink-0 cursor-pointer rounded-xl border border-line bg-surface p-1 transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-50" />
          <span className="font-mono text-[11px] tabular-nums text-fg-muted">{borderColor.toUpperCase()}</span>
        </div>
      </div>}
      {layout.layout === "split" && (
        <div className="space-y-1 text-xs">
          <Label htmlFor={`${id}-${role}-fit`} className="text-xs font-normal">显示方式</Label>
          <Select key={selectKey} disabled={selectDisabled} value={w.fit} onValueChange={(fit) => update({ fit: fit as ScreenWindow["fit"] })}>
            <SelectTrigger id={`${id}-${role}-fit`} size="sm" aria-label={`${label}显示方式`} className="w-full text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="Contain">完整显示</SelectItem>
              <SelectItem value="Cover">裁剪填满</SelectItem>
            </SelectContent>
          </Select>
        </div>
      )}
    </div></fieldset>;
  };
  return <section aria-label="素材与数字人同屏" className="p-4"><h2 className="text-sm font-semibold">素材与数字人同屏{layout.enabled ? " · 已开启" : ""}</h2><div className="mt-3 space-y-4">
    <div className="flex items-center justify-between gap-3">
      <Label htmlFor={`${id}-enabled`} className="cursor-pointer text-xs font-medium">启用同屏</Label>
      <Switch id={`${id}-enabled`} checked={layout.enabled} onCheckedChange={(enabled) => onChange({ ...layout, enabled })} />
    </div>
    <fieldset disabled={!layout.enabled} className="space-y-4 disabled:opacity-50">
      <div className="space-y-1.5 text-xs">
        <Label htmlFor={`${id}-layout`} className="text-xs font-normal">同屏布局</Label>
        <Select key={selectKey} disabled={selectDisabled} value={layout.layout} onValueChange={(next) => {
          // 新选头像默认白色细描边，已保存的旧头像不自动加边。
          onChange({ ...layout, layout: next as SplitScreen["layout"], ...(next === "circle" && !layout.circleAvatar ? { circleAvatar: { ...defaultCircleAvatar, borderWidth: 6 } } : {}) });
        }}>
          <SelectTrigger id={`${id}-layout`} size="sm" aria-label="同屏布局" className="w-full text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="split">分区同屏</SelectItem>
            <SelectItem value="overlay">人物叠加</SelectItem>
            <SelectItem value="circle">圆形头像</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {layout.layout === "circle" && <div className="space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <AvatarNumberInput label="头像开始时间（秒）" value={circle.start} min={0} step="any" onChange={(start) => updateCircle({ start })} />
          <AvatarNumberInput label="头像持续时间（秒）" value={circle.duration} min={0.1} step="any" onChange={(duration) => updateCircle({ duration })} onClear={() => updateCircle({ duration: undefined })} />
        </div>
        {window("avatar", "数字人")}
        <p className="text-xs leading-relaxed text-muted-foreground">头像只在指定时段内有素材时显示。时长留空持续到片尾，描边宽度填 0 可关闭描边。</p>
      </div>}
      {children}
      {onRemoveBackgroundChange && <div className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor={`${id}-remove-bg`} className="cursor-pointer text-xs font-normal">同屏时去除数字人背景</Label>
          <Switch id={`${id}-remove-bg`} checked={removeBackground} disabled={!layout.enabled || layout.layout === "circle"} onCheckedChange={(checked) => onRemoveBackgroundChange(checked)} />
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{layout.layout === "circle" ? "圆形头像保留圆内背景，不使用人物抠像。" : "SDK 本地抠像仅供预览，与云端成片可能不一致；抠像时圆角和矩形边框不生效。"}</p>
      </div>}
      {layout.layout === "split" ? <>
        <div className="flex items-center justify-between gap-3 text-xs">
          <Label htmlFor={`${id}-bg-color`} className="text-xs font-normal">背景颜色</Label>
          <div className="flex items-center gap-2">
            <span className="font-mono text-[11px] tabular-nums text-fg-muted">{layout.backgroundColor.toUpperCase()}</span>
            <input id={`${id}-bg-color`} type="color" aria-label="同屏背景颜色" value={layout.backgroundColor} onChange={(event) => onChange({ ...layout, backgroundColor: event.target.value })}
              className="h-8 w-11 shrink-0 cursor-pointer rounded-xl border border-line bg-surface p-1 transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-50" />
          </div>
        </div>
        {window("material", "素材")}
      </> : <p className="text-xs text-muted-foreground">素材完整显示在全画布，空白处用模糊背景填充，不裁剪素材。</p>}
      {layout.layout !== "circle" && window("avatar", "数字人")}
      <p className="text-xs text-muted-foreground">X/Y 为窗口左上角相对整张成片画布的百分比。{layout.layout === "circle" ? "头像在窗口内保持正圆，圆内保留原背景；真实头部由合成时自动定位，检测不到则退回直接切换：有素材时只显示素材，无素材时显示数字人。" : "数字人按原视频框定位和等比缩放。"}字幕由你手动安排位置。</p>
      {(["subtitle", "subtitleEn"] as const).map((role) => <fieldset key={role}><legend className="mb-2 text-xs font-semibold">同屏{role === "subtitle" ? "中文" : "英文"}字幕</legend><div className="grid grid-cols-2 gap-2">
        {number(`${role === "subtitle" ? "中文" : "英文"}字幕中心 X %`, layout[role].x, (x) => onChange({ ...layout, [role]: { ...layout[role], x } }))}
        {number(`${role === "subtitle" ? "中文" : "英文"}字幕垂直位置 Y %`, layout[role].y, (y) => onChange({ ...layout, [role]: { ...layout[role], y } }))}
      </div></fieldset>)}
      <p className="text-xs text-muted-foreground">Remotion 字效按内容框中心定位，与普通字效的位置设置一致；普通字幕的 Y 仍表示文字顶部。</p>
    </fieldset>
    <p className="text-xs leading-relaxed text-muted-foreground">仅命中素材时同屏，没有素材时显示完整数字人，不抠像。圆形蒙版显示期间暂停同屏。纯素材合成忽略此设置。同屏不使用转场，数字人在上。</p>
  </div></section>;
}
