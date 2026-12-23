/** 字体库：左侧按真实字形浏览家族，右侧常驻字样；上传、搜索与详情仍共用原有接口和资源清理。 */
import { useRef, useState } from "react";
import { Upload } from "lucide-react";
import { Icon } from "@/components/studio/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "sonner";
import { FONT_SLOTS, previewUrl } from "./api";
import { FontDetails } from "./FontDetails";
import { FontSpecimen, type FaceLoader } from "./FontSpecimen";
import type { FontFaceInfo } from "./api";
import { cn } from "@/lib/utils";
import { FontName } from "./FontName";
import { SLOT_NAMES, SOURCES, sizeText } from "./format";
import { useFonts, type Previewer } from "./useFonts";

/** 字体库页面；`previewer` 与 `loader` 供测试替换预览条的绘制与字样的字体文件注册。 */
export function FontLibrary({ previewer, loader }: { previewer?: Previewer; loader?: FaceLoader }) {
  const { fonts, loadError, problem, uploading, upload, reload } = useFonts();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  // 家族内的字形与详情共用右栏；列表、右栏各自滚动，页签切换卸载旧字形。
  const [page, setPage] = useState<FontFaceInfo["slot"] | "details">("regular");
  const [noticeOpen, setNoticeOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const needle = query.trim().toLowerCase();
  const shown = (fonts ?? []).filter((font) => !needle || `${font.label} ${font.family} ${font.style}`.toLowerCase().includes(needle));
  const current = shown.find((font) => font.family === selected) ?? shown[0];
  const face = current?.faces.find((face) => face.slot === page) ?? current?.faces[0];
  const activePage = page === "details" ? "details" : face?.slot ?? "regular";
  /** 上传一个字体；成功后字库已刷新，用轻提示告知（库里本来就有这个文件时说明已在库里，上传前修过文件时一并说明），失败的原因显示在页面上。 */
  async function addFont(file: File) {
    const uploaded = await upload(file, previewer);
    if (input.current) input.current.value = "";
    if (!uploaded) return;
    const fixed = uploaded.repairs.length ? `（已自动修复字体文件：${uploaded.repairs.join("；")}）` : "";
    toast.success(`${uploaded.created ? `已添加字体：${uploaded.font.family}` : `字体已在字体库里：${uploaded.font.family}`}${fixed}`);
  }
  return (
    <section aria-label="字体库" className="relative mx-auto flex h-full max-w-[1600px] flex-col overflow-hidden px-4 py-5 sm:px-8">
      <header className="mb-5 flex shrink-0 flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <span className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-brand-soft text-brand" aria-hidden="true">
            <Icon name="text-square" variant="duotone" className="size-5" />
          </span>
          <div>
            <h1 className="sketch-text text-2xl leading-tight">字体库</h1>
            <p className="mt-0.5 text-xs text-fg-muted">浏览团队共享字体与字样预览，支持上传 .ttf / .otf</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <input ref={input} type="file" accept=".ttf,.otf,font/ttf,font/otf" aria-label="选择字体文件" className="sr-only" tabIndex={-1}
            onChange={(event) => { const file = event.target.files?.[0]; if (file) void addFont(file); }} />
          <Button type="button" variant="default" disabled={uploading} onClick={() => input.current?.click()}>
            {uploading ? <Spinner /> : <Upload aria-hidden="true" />}{uploading ? "正在上传…" : "上传字体"}
          </Button>
        </div>
      </header>
      {problem && <p role="alert" className="mb-4 rounded-2xl border border-danger/25 bg-danger/8 px-4 py-2.5 text-sm text-destructive">{problem}</p>}
      {loadError && <div role="alert" className="mb-4 flex items-center gap-3 rounded-2xl border border-danger/25 bg-danger/8 px-4 py-2.5 text-sm text-destructive"><span>{loadError}</span><Button type="button" variant="outline" size="sm" onClick={reload}>重试</Button></div>}
      <div className="grid min-h-0 flex-1 gap-4 overflow-y-auto lg:grid-cols-[minmax(260px,31%)_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)] lg:overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-col rounded-[24px] bg-surface p-4 shadow-xs">
          <div className="relative shrink-0">
            <Icon name="magnifier" className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-fg-subtle" />
            <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索字体名称或风格…" aria-label="搜索字体" className="h-10 rounded-full border-transparent bg-raised pl-10 text-sm shadow-none focus-visible:border-brand/40 focus-visible:bg-surface" />
          </div>
          <p className="my-3 shrink-0 px-1 text-xs text-muted-foreground" role="status">{fonts ? `共 ${fonts.length} 个字体${needle ? `，匹配 ${shown.length} 个` : ""}` : ""}</p>
          {!fonts && !loadError && <div className="space-y-2.5" aria-label="正在读取字体库">{Array.from({ length: 6 }, (_, index) => <Skeleton key={index} className="h-24 rounded-2xl" />)}</div>}
          {fonts && shown.length === 0 && <Empty><EmptyHeader><EmptyTitle>没有匹配的字体</EmptyTitle><EmptyDescription>换一个名称或风格关键词试试。</EmptyDescription></EmptyHeader></Empty>}
          <ul aria-label="字体家族" className="relative max-h-[40dvh] min-h-0 space-y-1.5 overflow-y-auto pr-1 lg:max-h-none lg:flex-1">
            {shown.map((font) => <li key={font.family}>
              <button type="button" aria-label={`选择字体 ${font.label}`} aria-pressed={current?.family === font.family}
                onClick={() => { setSelected(font.family); setPage("regular"); }}
                className={cn("relative w-full rounded-2xl px-4 py-3.5 text-left transition-colors hover:bg-raised", current?.family === font.family && "bg-brand-soft/65 text-brand-soft-fg")}>
                <FontName label={font.label} url={previewUrl(font)} className="h-9 w-full" />
                <p className="mt-2 truncate font-mono text-[11px] text-muted-foreground">{font.family}</p>
                <div className="mt-1.5 flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
                  <span>{font.faces.map((face) => SLOT_NAMES[face.slot]).join(" · ")}</span><span>{SOURCES[font.source]}</span>
                </div>
                <span className="sr-only">{font.style} · {sizeText(font.size)}</span>
              </button>
            </li>)}
          </ul>
        </div>
        <div className="min-h-0 min-w-0 rounded-[24px] bg-surface p-5 shadow-xs lg:flex lg:flex-col" aria-label="字体预览">
          {current && <Tabs value={activePage} onValueChange={(value) => setPage(value as typeof page)} className="min-h-0 flex-1 gap-0">
            <header className="flex shrink-0 flex-wrap items-center justify-between gap-4 border-b border-line pb-4">
              <div><p className="text-xs text-fg-subtle">字样</p><h2 className="mt-1 text-xl font-semibold tracking-tight">{current.label}</h2></div>
              <TabsList aria-label="字体页面" className="h-auto flex-wrap justify-start">
                {FONT_SLOTS.map((slot) => <TabsTrigger key={slot} value={slot} disabled={!current.faces.some((face) => face.slot === slot)} title={current.faces.some((face) => face.slot === slot) ? undefined : "未上传此字形"}>{SLOT_NAMES[slot]}</TabsTrigger>)}
                <TabsTrigger value="details">字体详情</TabsTrigger>
              </TabsList>
            </header>
            <TabsContent key={`${current.family}:${activePage}`} value={activePage} className="relative min-h-0 pt-5 lg:overflow-y-auto lg:pr-2">
              {activePage === "details" ? <FontDetails font={current} />
                : face?.file_url ? <FontSpecimen font={current} face={{ ...face, file_url: face.file_url }} loader={loader} />
                : <p className="py-14 text-sm text-fg-muted">本机未安装该字体文件，无法查看字样。</p>}
            </TabsContent>
          </Tabs>}
        </div>
      </div>
      <button
        type="button"
        onClick={() => setNoticeOpen(true)}
        className="mt-4 flex shrink-0 items-center justify-between gap-3 rounded-2xl bg-surface px-4 py-2.5 text-left text-xs text-fg-muted shadow-xs transition-colors hover:bg-hover/60 hover:text-fg"
      >
        <span className="flex min-w-0 items-center gap-2">
          <Icon name="info-circle" className="size-4 shrink-0 text-fg-subtle" />
          <span className="truncate font-medium">上传说明：字体共享给所有人，上传后不能删除，请确认使用权限。</span>
        </span>
        <span className="shrink-0 text-[11px] font-medium text-brand">查看详情</span>
      </button>
      <Dialog open={noticeOpen} onOpenChange={setNoticeOpen}>
        <DialogContent className="rounded-[24px] border-line-strong bg-surface p-0 shadow-pop sm:max-w-md">
          <DialogHeader className="flex-row items-center gap-3 border-b border-line px-6 py-4 pr-12 text-left">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-2xl bg-brand-soft text-brand" aria-hidden="true">
              <Icon name="info-circle" variant="duotone" className="size-4" />
            </span>
            <div className="min-w-0 space-y-0.5">
              <DialogTitle className="text-base">字体上传说明</DialogTitle>
              <DialogDescription className="text-xs">上传前请确认字体授权与使用范围</DialogDescription>
            </div>
          </DialogHeader>
          <ul className="space-y-3 px-6 py-5 text-xs leading-relaxed text-fg-muted">
            <li><span className="font-medium text-fg">共享与不可删除：</span>字体共享给所有人，上传后不能删除，请确认使用权限。</li>
            <li><span className="font-medium text-fg">格式与去重：</span>支持 .ttf 与 .otf，同一个文件只能上传一次。</li>
            <li><span className="font-medium text-fg">家族与字形归类：</span>同一家族的常规、粗体、斜体、粗斜体归入同一字体，其他字重单独展示，同一字形的其他版本另列。</li>
          </ul>
          <DialogFooter className="border-t border-line px-6 py-3.5">
            <Button type="button" size="sm" className="rounded-full px-5" onClick={() => setNoticeOpen(false)}>知道了</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
