/** 圆形蒙版入口与右侧设置；取景参数仅作用于预览，留量与羽化随模板保存。 */
import { useEffect, useId, useState, type ReactNode, type RefObject } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { defaultAvatarEffects, type AvatarEffects } from "./avatarEffects";
import type { ScreenPoint } from "./splitScreen";
import { RemoveObjectButton } from "./RemoveObjectButton";

/** 效果数值保留本地输入；只有原生范围校验通过才写入共享草稿，保存入口仍检查未完成输入。 */
export function AvatarNumberInput({ ref, label, value, min, max, step, onChange, onClear }: {
  ref?: RefObject<HTMLInputElement | null>;
  label: string; value: number | undefined; min: number; max?: number; step: number | "any"; onChange: (value: number) => void; onClear?: () => void;
}) {
  const [input, setInput] = useState({ text: String(value ?? ""), invalid: false });
  useEffect(() => setInput({ text: String(value ?? ""), invalid: false }), [value]);
  // 撤销尺寸时上限可能变化而已存描边不变。超限输入恢复合法后，以这次编辑或历史快照中的值为准。
  useEffect(() => {
    if (max !== undefined && input.invalid && ref?.current?.validity.valid) {
      setInput({ text: String(value ?? ""), invalid: false });
    }
  }, [input.invalid, max, ref, value]);
  return <label className="block space-y-1 text-xs">{label}<Input ref={ref} data-avatar-effect aria-label={label} aria-invalid={input.invalid} type="number" min={min} max={max} step={step} required={!onClear} placeholder={onClear ? "到片尾" : undefined} value={input.text}
    onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
    onChange={(event) => {
      const valid = event.currentTarget.validity.valid;
      setInput({ text: event.currentTarget.value, invalid: !valid });
      if (!valid) return;
      if (onClear && !event.currentTarget.value) onClear();
      else onChange(event.currentTarget.valueAsNumber);
    }} />{input.invalid && <span role="alert" className="block text-destructive">预览参数无效，请输入{max === undefined ? `不小于 ${min} 的秒数` : ` ${min}～${max} 的有效数值`}。</span>}</label>;
}

/** 工作区保存的预览参数；回车不提交表单，来源与取景不影响成片定位。 */
export function AvatarPreviewControls({ source, center, disabled, onSourceChange, onCenterChange }: {
  disabled: boolean;
  source: number; center?: ScreenPoint; onSourceChange: (source: number) => void; onCenterChange: (center: ScreenPoint) => void;
}) {
  const sourceId = useId();
  return <div className="space-y-3 text-xs">
    <div className="space-y-1.5">
      <Label htmlFor={sourceId} className="text-xs font-normal">数字人预览来源</Label>
      {/* 切换编辑锁时关闭挂在表单外的菜单，保留受控的来源值。 */}
      <Select key={disabled ? "locked" : "enabled"} disabled={disabled} value={String(source)} onValueChange={(value) => onSourceChange(Number(value))}>
        <SelectTrigger id={sourceId} size="sm" aria-label="数字人预览来源" className="w-full text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {[0, 1, 2].map((index) => <SelectItem key={index} value={String(index)}>视频 {index + 1}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
    {center && <>
      <div className="grid grid-cols-2 gap-2">{(["x", "y"] as const).map((axis) => <label key={axis} className="space-y-1">预览取景 {axis.toUpperCase()}（%）<Input aria-label={`预览取景 ${axis.toUpperCase()}（%）`} type="number" min={0} max={100} step={1} value={center[axis]} onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }} onChange={(event) => { const value = event.target.valueAsNumber; if (Number.isFinite(value)) onCenterChange({ ...center, [axis]: Math.max(0, Math.min(100, value)) }); }} /></label>)}</div>
      <p className="leading-relaxed text-muted-foreground">当前位置仅用于预览，成片会自动定位人脸。</p>
    </>}
  </div>;
}

/** 圆形蒙版与同屏圆形头像共用留量、羽化；两处实际编辑同一份保存规则。 */
export function AvatarCircleControls({ value, onChange }: { value?: AvatarEffects; onChange: (value: AvatarEffects) => void }) {
  const config = value ?? defaultAvatarEffects();
  return <fieldset className="grid grid-cols-2 gap-2">
    {([['circleScale', '头部圆形留量（倍）', 1, 3, 0.1], ['feather', '圆边羽化', 0, 0.2, 0.01]] as const).map(([key, label, min, max, step]) =>
      <AvatarNumberInput key={key} label={label} min={min} max={max} step={step} value={config[key]} onChange={(next) => onChange({ ...config, [key]: next })} />)}
  </fieldset>;
}

/** 起点和时长按成片秒数保存；关闭面板保留效果，移除对象才停用蒙版。 */
export function AvatarEffectsEditor({ value, onChange, onClose, onRemove, children }: { value: AvatarEffects; onChange: (value: AvatarEffects) => void; onClose: () => void; onRemove: () => void; children?: ReactNode }) {
  return <section aria-label="圆形蒙版设置" className="space-y-3 border-b p-4">
    <div className="flex items-center justify-between"><h2 className="text-[13px] font-semibold">圆形蒙版</h2><Button type="button" variant="ghost" size="icon-xs" aria-label="关闭圆形蒙版设置" onClick={onClose}><X className="size-3.5" /></Button></div>
    <div className="grid grid-cols-2 gap-2">
      <AvatarNumberInput label="开始时间（秒）" min={0} step="any" value={value.openingStart} onChange={(openingStart) => onChange({ ...value, openingStart })} />
      <AvatarNumberInput label="持续时间（秒）" min={0.1} max={300} step={0.1} value={value.openingDuration} onChange={(openingDuration) => onChange({ ...value, openingDuration })} />
    </div>
    <AvatarCircleControls value={value} onChange={onChange} />
    {children}
    <RemoveObjectButton onRemove={onRemove} onClose={onClose} />
  </section>;
}

/** 点击即添加圆形蒙版；重复选择只打开该对象，不重置参数。 */
export function AvatarMaskCard({ onSelect }: { onSelect: () => void }) {
  return <div className="px-4 pb-4"><button type="button" aria-label="添加圆形蒙版" onClick={onSelect}
    className="w-full rounded-2xl border border-line bg-surface p-3.5 text-left transition-colors hover:border-brand/40 hover:bg-hover/60 focus-visible:outline-2 focus-visible:outline-ring">
    <div className="mx-auto mb-3 flex h-28 w-20 items-center justify-center rounded-xl bg-raised" aria-hidden="true"><span className="size-12 rounded-full border-2 border-foreground/50 bg-surface" /></div>
    <span className="text-sm font-medium">圆形蒙版</span><span className="mt-1 block text-xs text-muted-foreground">点击添加，自定义显示时段</span>
  </button></div>;
}
