/** 蒙版素材卡片与右侧参数；图片成功上传才替换填充，关闭面板取消未完成上传，颜色和图片共用栏高。 */
import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { Hint } from "@/components/Hint";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { frameMaskBarHeight, type FrameMask, type FrameMaskCrop, type FrameMaskGradient, type FrameMaskImageFit } from "./frameMask";
import { PREVIEW_CANVAS } from "./timeline";
import { FrameMaskImageDialog } from "./FrameMaskImageDialog";
import { RemoveObjectButton } from "./RemoveObjectButton";
import { frameMaskImageUrl, uploadFrameMaskImage } from "./api";

/** 与预览的 fetch 一样发起跨域请求，避免缩略图先缓存不带跨域响应头的 PNG。 */
function ImageThumbnail({ imageId, fit, label }: { imageId: string; fit?: FrameMaskImageFit; label: string }) {
  return <img crossOrigin="anonymous" src={frameMaskImageUrl(imageId)} alt={label} className="size-full" style={{ objectFit: fit ?? "fill" }} />;
}

/** 蒙版页签只列出实际可用的类型，重复选择保留当前参数。 */
export function FrameMaskCard({ mask, onSelect }: { mask?: FrameMask; onSelect: () => void }) {
  return <div className="space-y-3 p-4">
    <p className="text-xs text-muted-foreground">在原视频上叠加纯色、渐变或图片背景，不改变视频构图。</p>
    <button type="button" aria-label="选择上下蒙版" onClick={onSelect}
      className="w-full rounded-2xl border border-line bg-surface p-3.5 text-left transition-colors hover:border-brand/40 hover:bg-hover/60 focus-visible:outline-2 focus-visible:outline-ring">
      <div className="relative mx-auto mb-3 aspect-[9/16] h-28 overflow-hidden rounded-xl bg-raised" aria-hidden="true">
        {(["top", "bottom"] as const).map((edge) => {
          const bar = mask?.[edge], gradient = bar?.gradient;
          return <div key={edge} className={`absolute inset-x-0 ${edge === "top" ? "top-0" : "bottom-0"}`}
            style={{ height: `${bar?.height ?? (edge === "top" ? 18.4 : 16.6)}%`, background: bar?.imageId ? undefined : gradient?.enabled ? `linear-gradient(to ${gradient.direction === "up" ? "top" : "bottom"}, ${bar!.color} 0%, ${gradient.endColor} ${gradient.range}%)` : bar?.color ?? "#0E2C42" }}>
            {bar?.imageId && <ImageThumbnail imageId={bar.imageId} fit={bar.imageFit} label={`${edge === "top" ? "上栏" : "下栏"}图片`} />}
          </div>;
        })}
      </div>
      <span className="text-sm font-medium">上下蒙版</span>
      <span className="mt-1 block text-xs text-muted-foreground">{mask ? "点击设置高度、填充方式与开关" : "点击添加，整段显示"}</span>
    </button>
  </div>;
}

/** 每条栏最多占半屏；实时更新草稿，关闭保留其配置。 */
export function FrameMaskPanel({ mask, onChange, onRemove, onClose, onUploadingChange }: { mask: FrameMask; onChange: (mask: FrameMask) => void; onRemove: () => void; onClose: () => void; onUploadingChange?: (uploading: boolean) => void }) {
  const [pending, setPending] = useState<{ edge: keyof FrameMask; file: File } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const inputs = useRef<Partial<Record<"top" | "bottom", HTMLInputElement>>>({});
  const upload = useRef<AbortController | null>(null);
  const latest = useRef({ mask, onChange, onUploadingChange });
  latest.current = { mask, onChange, onUploadingChange };
  useEffect(() => () => { upload.current?.abort(); latest.current.onUploadingChange?.(false); }, []);

  /** 取消选区或关闭弹窗时终止请求，原来的颜色、图片和栏高不变。 */
  function cancelImage() {
    upload.current?.abort();
    setPending(null); setError(""); setUploading(false);
    latest.current.onUploadingChange?.(false);
  }

  /** 确认选区后才上传；失败保留选区供重试，成功合并最新栏高，关闭后的迟到结果不再生效。 */
  async function confirmImage(crop: FrameMaskCrop, imageFit: FrameMaskImageFit) {
    if (!pending || uploading) return;
    const { edge, file } = pending;
    const controller = new AbortController();
    upload.current?.abort();
    upload.current = controller;
    setUploading(true); setError(""); latest.current.onUploadingChange?.(true);
    try {
      const imageId = await uploadFrameMaskImage(file, crop, controller.signal);
      if (controller.signal.aborted) return;
      const current = latest.current.mask;
      latest.current.onChange({ ...current, [edge]: { ...current[edge], imageId, imageFit } });
      setPending(null);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "图片上传失败，请重试");
    } finally {
      if (!controller.signal.aborted) { setUploading(false); latest.current.onUploadingChange?.(false); }
    }
  }
  return <section aria-label="上下蒙版设置" className="space-y-5 p-4">
    <div className="flex items-center justify-between">
      <h2 className="text-[13px] font-semibold">上下蒙版</h2>
      <Hint label="关闭蒙版设置"><Button type="button" variant="ghost" size="icon-xs" aria-label="关闭蒙版设置" onClick={onClose}><X className="size-3.5" aria-hidden="true" /></Button></Hint>
    </div>
    {pending && <FrameMaskImageDialog file={pending.file} label={pending.edge === "top" ? "上栏" : "下栏"}
      barHeight={frameMaskBarHeight(mask[pending.edge].height, PREVIEW_CANVAS.height)}
      uploading={uploading} error={error} onConfirm={confirmImage} onCancel={cancelImage} />}
    {(["top", "bottom"] as const).map((edge) => {
      const bar = mask[edge];
      const pixels = frameMaskBarHeight(bar.height, PREVIEW_CANVAS.height);
      const label = edge === "top" ? "上栏" : "下栏";
      const gradient: FrameMaskGradient = bar.gradient ?? { enabled: false, endColor: "#07101F", direction: edge === "top" ? "up" : "down", range: 100 };
      const colorLabel = `${label}${gradient.enabled ? "起始色" : "颜色"}`;
      return <div key={edge} className="space-y-3">
        <div className="flex items-center justify-between"><Label>{label}</Label><Switch aria-label={`启用${label}`} checked={bar.enabled} onCheckedChange={(enabled) => onChange({ ...mask, [edge]: { ...bar, enabled } })} /></div>
        <input type="file" accept=".png,.jpg,.jpeg,.webp" className="hidden" aria-label={`上传${label}图片`}
          ref={(input) => { if (input) inputs.current[edge] = input; }} disabled={!!pending}
          onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) setPending({ edge, file }); }} />
        <ToggleGroup type="single" spacing={1} disabled={!!pending} aria-label={`${label}填充方式`} value={bar.imageId ? "image" : gradient.enabled ? "gradient" : "solid"}
          className="grid w-full grid-cols-3 gap-1 rounded-full bg-raised p-1"
          onValueChange={(value) => {
            if (value === "image") { inputs.current[edge]?.click(); return; }
            if (value) onChange({ ...mask, [edge]: { ...bar, imageId: "", imageFit: undefined, gradient: { ...gradient, enabled: value === "gradient" } } });
          }}>
          <ToggleGroupItem value="solid" aria-label={`${label}纯色`} className="h-7 w-full rounded-full border-0 bg-transparent px-2 text-xs font-medium text-fg-muted shadow-none transition-colors hover:bg-hover/60 hover:text-fg data-[state=on]:bg-brand-soft data-[state=on]:text-brand-soft-fg">纯色</ToggleGroupItem>
          <ToggleGroupItem value="gradient" aria-label={`${label}渐变`} className="h-7 w-full rounded-full border-0 bg-transparent px-2 text-xs font-medium text-fg-muted shadow-none transition-colors hover:bg-hover/60 hover:text-fg data-[state=on]:bg-brand-soft data-[state=on]:text-brand-soft-fg">渐变</ToggleGroupItem>
          <ToggleGroupItem value="image" aria-label={`${label}图片`} className="h-7 w-full rounded-full border-0 bg-transparent px-2 text-xs font-medium text-fg-muted shadow-none transition-colors hover:bg-hover/60 hover:text-fg data-[state=on]:bg-brand-soft data-[state=on]:text-brand-soft-fg">图片</ToggleGroupItem>
        </ToggleGroup>
        <div className="space-y-2">
          <Label>{label}高度 / 画布百分比</Label>
          <div className="flex items-center gap-3">
            <Slider label={`${label}高度滑块`} min={0} max={50} step={0.1} value={[bar.height]} className="flex-1"
              onValueChange={([height]) => onChange({ ...mask, [edge]: { ...bar, height } })} />
            <Input aria-label={`${label}高度`} type="number" min={0} max={50} step={0.1} value={bar.height} className="w-20"
              onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
              onChange={(event) => {
                const value = event.target.value;
                if (value !== "" && Number.isFinite(Number(value))) onChange({ ...mask, [edge]: { ...bar, height: Math.max(0, Math.min(50, Number(value))) } });
              }} />
          </div>
        </div>
        {bar.imageId && <div className="space-y-2">
          <div className="mx-auto max-h-32 overflow-hidden rounded border" style={{ aspectRatio: pixels ? PREVIEW_CANVAS.width / pixels : 3 }}>
            <ImageThumbnail imageId={bar.imageId} fit={pixels ? bar.imageFit : "contain"} label={`${label}图片缩略图`} />
          </div>
          <Button type="button" variant="outline" size="sm" disabled={!!pending} onClick={() => inputs.current[edge]?.click()}>更换{label}图片</Button>
          <p className="text-xs text-muted-foreground">{bar.imageFit === "cover" ? "选区等比铺满，调整栏高后边缘可能被裁切。" : bar.imageFit === "contain" ? "整图等比显示，留白处透出视频。" : "旧图沿用原布局，重新选择原图可手动裁剪。"}</p>
        </div>}
        {!bar.imageId && <div className="flex items-center gap-3"><Label>{colorLabel}</Label><input aria-label={colorLabel} type="color" value={bar.color}
          onChange={(event) => onChange({ ...mask, [edge]: { ...bar, color: event.target.value } })} className="h-8 w-11 shrink-0 cursor-pointer rounded-xl border border-line bg-surface p-1 transition-colors hover:border-line-strong" /><span className="font-mono text-xs tabular-nums text-fg-muted">{bar.color.toUpperCase()}</span></div>}
        {!bar.imageId && gradient.enabled && <>
          <div className="flex items-center gap-3"><Label>{label}结束色</Label><input aria-label={`${label}结束色`} type="color" value={gradient.endColor}
            onChange={(event) => onChange({ ...mask, [edge]: { ...bar, gradient: { ...gradient, endColor: event.target.value } } })} className="h-8 w-11 shrink-0 cursor-pointer rounded-xl border border-line bg-surface p-1 transition-colors hover:border-line-strong" /><span className="font-mono text-xs tabular-nums text-fg-muted">{gradient.endColor.toUpperCase()}</span></div>
          <div className="space-y-2"><Label>{label}渐变方向</Label>
            <ToggleGroup type="single" spacing={1} aria-label={`${label}渐变方向`} value={gradient.direction}
              className="grid w-full grid-cols-2 gap-1 rounded-full bg-raised p-1"
              onValueChange={(direction) => { if (direction === "up" || direction === "down") onChange({ ...mask, [edge]: { ...bar, gradient: { ...gradient, direction } } }); }}>
              <ToggleGroupItem value="down" aria-label={`${label}上到下`} className="h-7 w-full rounded-full border-0 bg-transparent px-2 text-xs font-medium text-fg-muted shadow-none transition-colors hover:bg-hover/60 hover:text-fg data-[state=on]:bg-brand-soft data-[state=on]:text-brand-soft-fg">上 → 下</ToggleGroupItem>
              <ToggleGroupItem value="up" aria-label={`${label}下到上`} className="h-7 w-full rounded-full border-0 bg-transparent px-2 text-xs font-medium text-fg-muted shadow-none transition-colors hover:bg-hover/60 hover:text-fg data-[state=on]:bg-brand-soft data-[state=on]:text-brand-soft-fg">下 → 上</ToggleGroupItem>
            </ToggleGroup>
          </div>
          <div className="space-y-2"><Label>{label}渐变范围 / 栏高百分比</Label>
            <div className="flex items-center gap-3">
              <Slider label={`${label}渐变范围滑块`} min={1} max={100} step={1} value={[gradient.range]} className="flex-1"
                onValueChange={([range]) => onChange({ ...mask, [edge]: { ...bar, gradient: { ...gradient, range } } })} />
              <Input aria-label={`${label}渐变范围`} type="number" min={1} max={100} step={1} value={gradient.range} className="w-20"
                onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
                onChange={(event) => {
                  const value = event.target.value;
                  if (value !== "" && Number.isFinite(Number(value))) onChange({ ...mask, [edge]: { ...bar, gradient: { ...gradient, range: Math.max(1, Math.min(100, Math.round(Number(value)))) } } });
                }} />
            </div>
            <p className="text-xs text-muted-foreground">100% 整栏过渡；50% 在前半栏过渡，后半栏保持结束色。</p>
          </div>
        </>}
      </div>;
    })}
    <p className="text-xs leading-relaxed text-muted-foreground">蒙版覆盖原视频并整段显示，现有文字和特效显示在其上方。关闭两栏可停用并保留参数，不再需要时可移除。</p>
    <RemoveObjectButton onRemove={onRemove} onClose={onClose} />
  </section>;
}
