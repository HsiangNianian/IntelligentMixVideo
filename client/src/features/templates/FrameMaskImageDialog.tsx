/** 在本地原图上选择蒙版区域，按实际栏高实时预览。确认后由参数面板上传，关闭释放临时图片地址。 */
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Crop, RotateCcw } from "lucide-react";
import { Dialog, DialogContent, DialogFooter, DialogHeader } from "@/components/studio/dialog";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { drawMaskImage, maskCrop, type FrameMaskCrop, type FrameMaskImageFit } from "./frameMask";
import { PREVIEW_CANVAS } from "./timeline";

/** barHeight 为当前栏的预览像素高度，传给上传接口的矩形始终使用原图像素。 */
interface Props {
  file: File;
  label: string;
  barHeight: number;
  uploading: boolean;
  error: string;
  onConfirm: (crop: FrameMaskCrop, fit: FrameMaskImageFit) => void;
  onCancel: () => void;
}

/** 透明格只显示在编辑器，导出区域始终保留原图透明度。 */
const transparentGrid = {
  backgroundImage: "conic-gradient(var(--color-line) 25%, transparent 0 50%, var(--color-line) 0 75%, transparent 0)",
  backgroundSize: "16px 16px",
};

/** 点击图片可把选框移到该处，框内拖动保留抓取位置；键盘和缩放也共用同一套边界。 */
export function FrameMaskImageDialog({ file, label, barHeight, uploading, error, onConfirm, onCancel }: Props) {
  const [url, setUrl] = useState("");
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [readError, setReadError] = useState("");
  const [fit, setFit] = useState<FrameMaskImageFit>("cover");
  const [zoom, setZoom] = useState(100);
  const [center, setCenter] = useState<{ x: number; y: number } | null>(null);
  const drag = useRef<{ id: number; dx: number; dy: number } | null>(null);
  const preview = useRef<HTMLCanvasElement>(null);
  const selection = useRef<HTMLCanvasElement | null>(null);
  const mode = barHeight ? fit : "contain";
  const width = image?.naturalWidth ?? 0, height = image?.naturalHeight ?? 0;
  const crop = image && mode === "cover"
    ? maskCrop(width, height, PREVIEW_CANVAS.width / barHeight, zoom / 100, center ?? { x: width / 2, y: height / 2 })
    : { x: 0, y: 0, width, height };
  const movable = !!image && !uploading && mode === "cover";

  useEffect(() => {
    if (file.size > 10 * 1024 * 1024) {
      setReadError("图片超过 10 MiB，请换一张图片。");
      return;
    }
    const local = URL.createObjectURL(file);
    setUrl(local);
    return () => URL.revokeObjectURL(local);
  }, [file]);

  // 预览只绘制一栏；移动选区不会改动模板或请求服务端。
  useEffect(() => {
    const context = preview.current?.getContext("2d");
    if (!context || !image || !barHeight) return;
    context.clearRect(0, 0, PREVIEW_CANVAS.width, barHeight);
    let source: HTMLImageElement | HTMLCanvasElement = image;
    if (crop.width !== width || crop.height !== height) {
      // 先按原像素隔离选区，再缩放，防止浏览器插值时混入框外颜色。拖动复用同一画布。
      const canvas = selection.current ??= document.createElement("canvas");
      if (canvas.width !== crop.width) canvas.width = crop.width;
      if (canvas.height !== crop.height) canvas.height = crop.height;
      const pixels = canvas.getContext("2d");
      if (!pixels) return;
      pixels.clearRect(0, 0, crop.width, crop.height);
      pixels.drawImage(image, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
      source = canvas;
    }
    drawMaskImage(context, source, { width: PREVIEW_CANVAS.width, height: barHeight, y: 0, imageFit: mode });
  }, [image, width, height, barHeight, mode, crop.x, crop.y, crop.width, crop.height]);

  /** 将预览上的指针坐标换回转正后的原图像素，拖出图片时仍跟随指针直到松开。 */
  function move(event: PointerEvent<HTMLButtonElement>) {
    if (!movable || (event.type === "pointermove" && !drag.current)) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - bounds.left) * width / bounds.width;
    const y = (event.clientY - bounds.top) * height / bounds.height;
    if (event.type === "pointerdown" && event.button === 0) {
      const inside = x >= crop.x && x <= crop.x + crop.width && y >= crop.y && y <= crop.y + crop.height;
      drag.current = { id: event.pointerId, dx: inside ? crop.x + crop.width / 2 - x : 0, dy: inside ? crop.y + crop.height / 2 - y : 0 };
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    if (drag.current?.id === event.pointerId) setCenter({ x: x + drag.current.dx, y: y + drag.current.dy });
  }

  return <Dialog open onOpenChange={(open) => { if (!open) onCancel(); }}>
    <DialogContent className="max-h-[calc(100vh-32px)] w-[min(800px,calc(100vw-32px))] overflow-y-auto">
      <DialogHeader icon={<Crop />} title={`裁剪${label}图片`} description={mode === "cover"
        ? "拖动选框或用方向键微调。选框比例跟随蒙版栏高。"
        : "保留原图的全部内容和透明度。"} />
      <div className="grid items-start gap-5 px-6 py-4 sm:grid-cols-[minmax(0,1fr)_minmax(220px,36%)]">
        <div className="flex h-[min(44vh,360px)] items-center justify-center overflow-hidden rounded-xl border bg-muted">
          {url && !readError && <button type="button" aria-label="移动裁剪框" disabled={!movable}
            className="relative block touch-none overflow-hidden select-none focus-visible:outline-2 focus-visible:outline-ring enabled:cursor-move"
            style={{ width: image ? `min(100%, ${44 * width / height}vh, ${360 * width / height}px)` : "100%", ...transparentGrid }}
            onPointerDown={move} onPointerMove={move} onLostPointerCapture={() => { drag.current = null; }}
            onKeyDown={(event) => {
              const step = event.shiftKey ? 10 : 1;
              const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
              const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
              if (!dx && !dy) return;
              event.preventDefault();
              setCenter({ x: crop.x + crop.width / 2 + dx, y: crop.y + crop.height / 2 + dy });
            }}>
            <img src={url} alt="蒙版原图" draggable={false} className="pointer-events-none block w-full"
              onError={() => setReadError("无法读取图片，请选择静态 PNG、JPEG 或 WebP 图片。")}
              onLoad={({ currentTarget }) => {
                if (!currentTarget.naturalWidth || !currentTarget.naturalHeight) setReadError("无法读取图片尺寸，请换一张图片。");
                else if (currentTarget.naturalWidth * currentTarget.naturalHeight > 20_000_000) setReadError("图片超过 2000 万像素，请换一张图片。");
                else setImage(currentTarget);
              }} />
            {image && mode === "cover" && <span aria-hidden="true" className="pointer-events-none absolute inset-ring-2 inset-ring-primary-foreground shadow-[0_0_0_100vmax_var(--color-scrim)] outline outline-primary"
              style={{ left: `${crop.x / width * 100}%`, top: `${crop.y / height * 100}%`, width: `${crop.width / width * 100}%`, height: `${crop.height / height * 100}%` }}>
              <span className="absolute inset-x-1/3 inset-y-0 border-x border-primary-foreground/60" />
              <span className="absolute inset-x-0 inset-y-1/3 border-y border-primary-foreground/60" />
            </span>}
          </button>}
          {!image && <span className="absolute px-6 text-sm text-muted-foreground">{readError ? "无法预览" : "正在读取图片…"}</span>}
        </div>
        <div className="space-y-5">
          <ToggleGroup type="single" spacing={1} value={mode} aria-label="图片显示方式" disabled={!image || uploading}
            className="grid w-full grid-cols-2 gap-1 rounded-full bg-raised p-1" onValueChange={(value) => { if (value === "cover" || value === "contain") setFit(value); }}>
            <ToggleGroupItem className="h-7 w-full rounded-full border-0 bg-transparent px-2 text-xs font-medium text-fg-muted shadow-none transition-colors hover:bg-hover/60 hover:text-fg data-[state=on]:bg-brand-soft data-[state=on]:text-brand-soft-fg" value="cover" disabled={!barHeight}>裁剪铺满</ToggleGroupItem>
            <ToggleGroupItem className="h-7 w-full rounded-full border-0 bg-transparent px-2 text-xs font-medium text-fg-muted shadow-none transition-colors hover:bg-hover/60 hover:text-fg data-[state=on]:bg-brand-soft data-[state=on]:text-brand-soft-fg" value="contain">保留整图</ToggleGroupItem>
          </ToggleGroup>
          <div className="space-y-2">
            <div className="flex justify-between text-xs"><span>{label}预览</span><span className="tabular-nums text-muted-foreground">{PREVIEW_CANVAS.width} × {barHeight}</span></div>
            {barHeight > 0 && <canvas ref={preview} aria-label={`${label}裁剪预览`} width={PREVIEW_CANVAS.width} height={barHeight}
              className="block w-full rounded-lg ring-1 ring-border" style={transparentGrid} />}
          </div>
          {mode === "cover" ? <div className="space-y-3">
            <div className="flex justify-between text-xs"><span>缩放</span><span className="tabular-nums">{zoom}%</span></div>
            <Slider label="裁剪缩放" min={100} max={500} step={5} value={[zoom]} aria-valuetext={`${zoom}%`}
              disabled={!movable} onValueChange={([value]) => setZoom(value)} />
            <Button type="button" size="sm" variant="ghost" className="-ml-2" disabled={!movable}
              onClick={() => { setCenter(null); setZoom(100); }}><RotateCcw aria-hidden="true" />重置选区</Button>
            <p className="text-xs leading-relaxed text-muted-foreground">只保存选框内的区域。重新取景时请再选一次原图。</p>
          </div> : <p className="text-xs leading-relaxed text-muted-foreground">{barHeight ? "整张图片等比居中，留白和透明区域透出视频。" : "当前栏高为 0，保留整图后调高即可显示。"}</p>}
        </div>
      </div>
      {(readError || error) && <p role="alert" className="px-6 pb-2 text-sm text-destructive">{readError || error}</p>}
      <DialogFooter note={image && `原图 ${width} × ${height}　选区 ${crop.width} × ${crop.height}`}>
        <Button type="button" variant="outline" className="rounded-full px-5" onClick={onCancel}>取消</Button>
        <Button type="button" className="rounded-full px-5" disabled={!image || uploading || !!readError} onClick={() => onConfirm(crop, mode)}>{uploading ? "正在上传…" : "确认上传"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
