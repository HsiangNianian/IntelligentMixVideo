/** 模板编辑中的 AI 资产：左侧按分类从发布目录添加或删除资产，右侧列出模板里的片段、所占的模板对象，并可选中调整参数。 */
import { useId, useState } from "react";
import { toast } from "sonner";
import { Pencil } from "lucide-react";
import { Icon } from "@/components/studio/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Hint } from "@/components/Hint";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { deleteSprite, listSprites, renameSprite } from "@/features/sprites/api";
import { cn } from "@/lib/utils";
import type { SpriteAsset } from "@/features/sprites/model";
import { CATEGORIES, TEXT_CATEGORIES, categoryOf, textCategoryOf, type CategoryId } from "@/features/sprites/parameters";
import { SpriteKind, TextEffectCategory } from "@/generated/imv/sprite/v1/sprite_pb";
import { textRoles, type RemotionClip } from "./model";
import { clipSlot } from "./clips";
import { effectTargets } from "./effects";
import type { useSpriteCatalog } from "./useSpriteCatalog";
import { AssetBrowser } from "./AssetBrowser";
import { SpriteCover } from "./SpriteCover";

type Catalog = ReturnType<typeof useSpriteCatalog>;

/**
 * 左侧资产区：标题字效、字幕字效、双语字效、滤镜、转场特效、视频特效六类分别浏览；搜索、重命名/分类和删除共用目录。
 * `placed` 是当前草稿（含未保存的修改）摆放的资产：它们不能删除，否则之后保存模板会因资产未发布被拒绝；重命名不受影响，
 * 模板只保存资产 ID，名称都从目录读取，改名后刷新目录即可。
 */
export function SpriteCatalog({ catalog, placed, onAdd }: { catalog: Catalog; placed: ReadonlySet<string>; onAdd: (asset: SpriteAsset, as?: "bubble") => void }) {
  const [deleting, setDeleting] = useState<SpriteAsset | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState("");
  const [renaming, setRenaming] = useState<SpriteAsset | null>(null);
  const [newName, setNewName] = useState("");
  const [newTextCategory, setNewTextCategory] = useState(TextEffectCategory.SUBTITLE);
  const [saving, setSaving] = useState(false);
  const [renameError, setRenameError] = useState("");
  const renameId = useId();
  // 未手动选择时打开第一个有资产的分类，新保存的资产不会藏在空分类后面。
  const [chosen, setChosen] = useState<CategoryId | null>(null);
  const category = chosen ?? CATEGORIES.find((item) => catalog.assets?.some((asset) => categoryOf(asset) === item.id))?.id ?? "subtitle";
  const shown = catalog.assets?.filter((asset) => categoryOf(asset) === category);

  /**
   * 删除确认的资产；仍被模板使用等失败原因留在弹窗里。成功或资产已不存在时关闭弹窗并刷新目录。
   * 请求失败不等于没删掉：超时、断线或服务端删除后才出错时资产可能已经不在，所以失败后重新读取目录核对，
   * 资产已不在目录里就按删除完成处理；目录也读不到时保留原失败原因。
   */
  async function remove() {
    if (!deleting || removing) return;
    const target = deleting;
    setRemoving(true); setRemoveError("");
    try {
      const removed = await deleteSprite(target.id);
      toast(removed ? `已删除资产「${target.name}」` : `资产「${target.name}」已被删除`);
      setDeleting(null);
    } catch (reason) {
      const gone = await listSprites().then((assets) => !assets.some((asset) => asset.id === target.id), () => false);
      if (gone) {
        toast(`资产「${target.name}」已被删除`);
        setDeleting(null);
      } else setRemoveError(reason instanceof Error ? reason.message : "删除资产失败");
    } finally { setRemoving(false); catalog.refresh(); }
  }

  /** 保存名称及用户改过的字效分类；失败保留草稿供重试，成功刷新目录及模板中显示的名称。 */
  async function rename() {
    if (!renaming || saving) return;
    const trimmed = newName.trim();
    if (!trimmed) { setRenameError("请输入资产名称"); return; }
    setSaving(true); setRenameError("");
    try {
      // 与打开弹窗时的分类比较；只改名称时省略分类，保留其他用户在此期间保存的选择。
      const textCategory = renaming.kind === SpriteKind.TEXT && !renaming.bilingual && newTextCategory !== textCategoryOf(renaming) ? newTextCategory : undefined;
      const asset = await renameSprite(renaming.id, trimmed, textCategory);
      toast(renaming.kind === SpriteKind.TEXT ? `已保存资产「${asset.name}」` : `已重命名为「${asset.name}」`);
      setRenaming(null); catalog.refresh();
    } catch (reason) { setRenameError(reason instanceof Error ? reason.message : "重命名失败"); }
    finally { setSaving(false); }
  }

  return (
    <section aria-label="AI 资产" className="space-y-2.5 p-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-[13px] font-semibold"><Icon name="stars" variant="duotone" className="size-4 text-brand" />AI 资产</h2>
        <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 rounded-full px-2.5 text-[11px] text-fg-muted hover:text-fg" onClick={catalog.refresh}><Icon name="restart" className="size-3.5" />刷新目录</Button>
      </div>
      <p className="text-[11px] leading-relaxed text-muted-foreground">{category === "title" || category === "subtitle" || category === "bilingual"
        ? "点封面应用到标题或字幕，点「加为气泡字」在当前播放位置插入固定文字。"
        : "资产画面以透明层叠加在预览上。转场加入统一列表，视频特效与画面特效共用一个名额。"}</p>
      {catalog.error && <p role="alert" className="text-[11px] text-destructive">{catalog.error}</p>}
      {catalog.assets && !catalog.assets.length && <p role="status" className="text-[11px] text-muted-foreground">还没有资产，请在字效工作区预览成功版本后点击右上角「保存资产」。</p>}
      {!!catalog.assets?.length && shown && (
        <AssetBrowser
          previewOnly={category === "title" || category === "subtitle" || category === "bilingual"}
          categories={CATEGORIES.map((item) => ({ value: item.id, label: item.label, count: catalog.assets!.filter((asset) => categoryOf(asset) === item.id).length }))}
          category={category}
          onCategory={(value) => setChosen(value as CategoryId)}
          categoriesLabel="AI 资产分类"
          searchLabel="搜索 AI 资产"
          searchPlaceholder="搜索资产名称"
          noun="资产"
          items={shown}
          searchText={(asset) => asset.name}
          card={(asset) => {
            const inUse = placed.has(asset.id);
            return {
              id: asset.id,
              name: asset.name,
              label: `添加 AI 资产：${asset.name}`,
              cover: (active) => <SpriteCover asset={asset} active={active} />,
              onSelect: () => onAdd(asset),
              secondaryAction: asset.kind === SpriteKind.TEXT && (
                <Button type="button" variant="ghost" size="sm" className="h-7 w-full rounded-none border-t border-line/60 bg-raised/55 px-1.5 text-[11px] font-medium text-fg-muted hover:bg-brand-soft hover:text-brand-soft-fg"
                  aria-label={`加为气泡字：${asset.name}`} onClick={() => onAdd(asset, "bubble")}>加为气泡字</Button>
              ),
              // 在用资产的删除按钮保留读屏说明，悬停在禁用按钮外层时也能看到原因。
              actions: <>
                <Hint label="重命名资产"><Button type="button" variant="secondary" size="icon" className="size-6 rounded-full" aria-label={`重命名 AI 资产：${asset.name}`} onClick={() => { setRenaming(asset); setNewName(asset.name); setNewTextCategory(textCategoryOf(asset)); setRenameError(""); }}><Pencil className="size-3.5" aria-hidden="true" /></Button></Hint>
                <Hint label={inUse ? "当前模板正在使用，移除片段后才能删除" : "删除资产"}><span className="inline-flex"><Button type="button" variant="secondary" size="icon" className="size-6 rounded-full" disabled={inUse} aria-describedby={inUse ? `sprite-in-use-${asset.id}` : undefined} aria-label={`删除 AI 资产：${asset.name}`} onClick={() => { setDeleting(asset); setRemoveError(""); }}><Icon name="trash-bin-minimalistic" className="size-3.5" /></Button></span></Hint>
              </>,
              // 列表标出画布规格，纯预览卡片只保留辅助说明。
              note: <span className="block px-1 pt-1 text-[10px] tabular-nums text-muted-foreground">预览 {Number(asset.seconds.toFixed(1))} 秒 · {asset.width}×{asset.height} @ {asset.fps} FPS{asset.bilingual && <span className="block">{asset.lines === 4 ? "双栏双语：上下两组，每组中文与英文" : "双语字效：上栏中文、下栏英文"}</span>}{inUse && <span id={`sprite-in-use-${asset.id}`} className="block">当前模板正在使用，移除片段后才能删除</span>}</span>,
            };
          }}
        />
      )}
      <Dialog open={renaming !== null} onOpenChange={(next) => { if (!next && !saving) setRenaming(null); }}>
        <DialogContent>
          <DialogHeader className="flex-row items-start gap-3.5 pr-8 text-left">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-2xl bg-brand-soft text-brand" aria-hidden="true">
              <Pencil className="size-4" />
            </span>
            <div className="min-w-0 space-y-1">
              <DialogTitle>重命名 AI 资产</DialogTitle>
              <DialogDescription>{renaming?.kind === SpriteKind.TEXT && !renaming.bilingual ? "修改资产名称和字效分类，所有人可见；分类用于资产筛选，不改变模板中的作用对象。名称不要求唯一。" : "只修改资产库里显示的名称，所有人可见；代码、参数和已使用它的模板不受影响，名称不要求唯一。"}</DialogDescription>
            </div>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void rename(); }}>
            <div className="space-y-2">
              <Label htmlFor={`${renameId}-name`}>资产名称</Label>
              <Input data-update-draft={renaming && (newName !== renaming.name || newTextCategory !== textCategoryOf(renaming)) ? `AI 资产 · ${renaming.name}` : undefined} id={`${renameId}-name`} required maxLength={100} value={newName} disabled={saving} onChange={(event) => { setNewName(event.target.value); setRenameError(""); }} />
            </div>
            {renaming?.bilingual && <p className="text-sm text-muted-foreground">字效分类：双语字效，由资产的中英双语内容自动识别。</p>}
            {renaming?.kind === SpriteKind.TEXT && !renaming.bilingual && <div className="space-y-2">
              <Label htmlFor={`${renameId}-category`}>字效分类</Label>
              <Select value={String(newTextCategory)} disabled={saving} onValueChange={(value) => { setNewTextCategory(Number(value) as TextEffectCategory); setRenameError(""); }}>
                <SelectTrigger id={`${renameId}-category`} className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>{TEXT_CATEGORIES.map((item) => <SelectItem key={item.value} value={String(item.value)}>{item.label}</SelectItem>)}</SelectContent>
              </Select>
            </div>}
            {renameError && <p role="alert" className="text-sm text-destructive">{renameError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" className="rounded-full px-5" disabled={saving} onClick={() => setRenaming(null)}>取消</Button>
              <Button type="submit" className="rounded-full px-5" disabled={saving}>{saving ? "正在保存…" : renaming?.kind === SpriteKind.TEXT ? "保存修改" : "保存名称"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog open={deleting !== null} onOpenChange={(next) => { if (!next && !removing) setDeleting(null); }}>
        <DialogContent>
          <DialogHeader className="flex-row items-start gap-3.5 pr-8 text-left">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-2xl bg-danger/15 text-danger" aria-hidden="true">
              <Icon name="trash-bin-minimalistic" variant="duotone" className="size-5" />
            </span>
            <div className="min-w-0 space-y-1">
              <DialogTitle>删除 AI 资产</DialogTitle>
              <DialogDescription>将从共享资产库永久删除「{deleting?.name}」，所有人都无法再添加它。仍被云端模板使用的资产不能删除；生成它的字效会话不受影响，可以重新保存到资产。</DialogDescription>
            </div>
          </DialogHeader>
          {removeError && <p role="alert" className="text-sm text-destructive">{removeError}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" className="rounded-full px-5" disabled={removing} onClick={() => setDeleting(null)}>取消</Button>
            <Button type="button" variant="destructive" className="rounded-full px-5" disabled={removing} onClick={() => void remove()}>{removing ? "正在删除…" : "确认删除"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** 右侧片段列表：显示名称、时间与是否改过参数，点选打开参数设置。资产已不可用时提示先移除，否则服务端会拒绝保存。 */
export function SpriteClips({ clips, catalog, duration, hidden, selected, onSelect }: {
  clips: RemotionClip[]; catalog: Catalog; duration: number | undefined;
  /** 所作用文字在当前预览中不显示的字效，与文字一起标为未应用。 */
  hidden?: ReadonlySet<string>;
  selected: string | null; onSelect: (id: string) => void;
}) {
  const { assets } = catalog;
  if (!clips.length && !catalog.error) return null;
  return (
    <section aria-label="已添加 AI 资产" className="space-y-2 border-b p-4">
      <div className="flex items-center justify-between"><h2 className="text-[13px] font-semibold">AI 资产</h2><span className="text-[11px] tabular-nums text-muted-foreground">{clips.length}</span></div>
      {!clips.length && <p className="text-[11px] text-muted-foreground">从左侧 AI 资产添加，点选后在右侧调整时间、参数与位置。</p>}
      {catalog.error && <p role="alert" className="text-[11px] text-destructive">{catalog.error}</p>}
      <ul className="space-y-1">
        {clips.map((clip) => {
          const asset = assets?.find((item) => item.id === clip.sprite_id);
          const name = asset?.name ?? (assets ? "未找到的资产" : "读取中…");
          const label = clip.fixed_text !== undefined ? `AI 气泡字 · ${clip.fixed_text || "待填写"}` : name;
          const end = duration === undefined ? undefined : Math.min(duration, clip.start + (clip.duration ?? asset?.seconds ?? 0));
          const timing = end === undefined ? "等待预览时间" : end <= clip.start || hidden?.has(clip.id) ? "当前视频未应用" : `${Number(clip.start.toFixed(1))}～${Number(end.toFixed(1))} 秒`;
          const edited = Object.keys(clip.parameters).length + Object.keys(clip.transform).length > 0;
          const slot = clipSlot(clip, asset);
          let place = slot ? effectTargets[slot] : asset ? "未选择作用对象" : "";
          if (slot === "bubble") place = name;
          else if (slot === "transition") place = `镜头转场 ${clip.transition_boundary ?? ""}`.trim();
          else if (slot === "title" || slot === "subtitle") {
            const english = slot === "title" ? "英文标题" : "英文字幕";
            place = clip.language === "en" ? `${english}字效` : `${textRoles[slot]}${asset?.bilingual ? "（中英双语）" : ""}字效`;
          }
          return <li key={clip.id} aria-label={`AI 资产：${label}`} className={cn("rounded-md border", selected === clip.id && "border-primary ring-1 ring-primary/20")}>
            <button type="button" className="block w-full min-w-0 px-2 py-1.5 text-left" aria-pressed={selected === clip.id} aria-label={`设置 AI 资产：${label}`} onClick={() => onSelect(clip.id)}><span className="block truncate text-[12px] font-medium">{label}</span><span className="block text-[11px] tabular-nums text-muted-foreground">{place && `${place} · `}{timing}{edited && " · 已调整参数"}{assets && !asset && " · 资产已不可用，保存前请移除"}</span></button>
          </li>;
        })}
      </ul>
    </section>
  );
}
