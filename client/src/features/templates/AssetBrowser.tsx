/** 资产浏览的共享骨架：可选的分类切换、搜索、资产网格或列表与分批显示；IMS 特效目录与 AI 资产目录各自独立使用，只提供各自的条目、封面和选择动作。 */
import { useId, useState, type ReactNode } from "react";
import { Check, Ellipsis, Image, Plus, SearchX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";

/** 每批显示的资产数；切换分类或搜索条件后回到第一批。 */
const PAGE_SIZE = 24;

/** 封面不可用时的明确占位，保留名称和选择入口。 */
export function CoverPlaceholder({ text }: { text: string }) {
  return (
    <span className="flex flex-col items-center gap-1 text-muted-foreground">
      <Image className="size-5" aria-hidden="true" />
      <span className="text-[11px]">{text}</span>
    </span>
  );
}

/** 资产卡片的内容；封面可以是节点，也可以按悬停/聚焦状态渲染（Remotion 封面据此轮播定格帧）。 */
export interface AssetCard {
  /** 稳定的列表键；内容变化需要重新挂载封面时由调用方改变它。 */
  id: string;
  name: string;
  /** 卡片按钮的无障碍名称，也是测试与读屏使用的操作说明。 */
  label: string;
  cover: ReactNode | ((active: boolean) => ReactNode);
  /** 缺省表示条目可重复添加，不显示选中态；布尔值同时决定对勾与 `aria-pressed`。 */
  selected?: boolean;
  disabled?: boolean;
  onSelect: () => void;
  /** 始终显示在封面下方的独立操作，不与封面按钮嵌套。 */
  secondaryAction?: ReactNode;
  /** 行右侧的操作按钮（如重命名、删除）；它们是选择按钮的兄弟节点，避免按钮嵌套。 */
  actions?: ReactNode;
  /** 名称下方的附加说明。 */
  note?: ReactNode;
}

/** 资产卡片：跟踪指针悬停与键盘聚焦（含操作按钮），把“正在被查看”的状态交给封面。 */
function Card({ card, grid, previewOnly }: { card: AssetCard; grid: boolean; previewOnly: boolean }) {
  const [active, setActive] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const { name, label, cover, selected, disabled, onSelect, actions, note } = card;
  return (
    <div
      className="relative min-w-0"
      onPointerEnter={() => setActive(true)}
      onPointerLeave={() => setActive(false)}
      onFocus={() => setActive(true)}
      onBlur={() => setActive(false)}
    >
      <Button
        type="button"
        variant="ghost"
        // 操作区留白须覆盖工作区未分层的 padding 规则，避免长说明落到绝对定位按钮下方。
        className={cn("template-asset-card h-auto w-full min-w-0 whitespace-normal rounded-lg border",
          previewOnly ? "template-asset-preview aspect-[1.85] overflow-hidden" : "min-h-[104px] justify-start gap-2 p-1.5 text-left",
          grid && !previewOnly && "relative flex-col gap-1 text-center", actions && !previewOnly && "pb-8!", selected && "is-selected")}
        aria-label={label}
        aria-pressed={selected}
        disabled={disabled}
        onClick={onSelect}
      >
        <span className={cn("flex shrink-0 items-center justify-center overflow-hidden", previewOnly ? "size-full [container-type:size]" : "size-16 rounded bg-muted", grid && "w-full")}>{typeof cover === "function" ? cover(active) : cover}</span>
        {!previewOnly && <span className="min-w-0 flex-1 max-w-full">
          <span className={cn("line-clamp-2 text-[12px] font-medium leading-4", grid && "text-[11px] wrap-anywhere")}>{name}</span>
          {note}
        </span>}
        {!previewOnly && !actions && <span className={cn("shrink-0", grid && "absolute top-12 right-2 rounded bg-card/80 p-0.5")}>
          {selected ? <Check className="size-3" aria-hidden="true" /> : <Plus className="size-3" aria-hidden="true" />}
        </span>}
      </Button>
      {card.secondaryAction}
      {previewOnly && note && <span className="sr-only">{note}</span>}
      {/* 重命名和删除仍收在角落的管理菜单。 */}
      {actions && (previewOnly ? (
        <Popover open={actionsOpen} onOpenChange={setActionsOpen}>
          <PopoverTrigger asChild>
            <Button type="button" variant="secondary" size="icon" aria-label={`管理资产：${name}`} className="template-preview-actions absolute right-1 top-1 size-6 transition-colors">
              <Ellipsis className="size-4" aria-hidden="true" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" aria-label={`管理资产：${name}`} className="flex w-auto gap-1 p-1" onClick={() => setActionsOpen(false)}>
            {actions}
          </PopoverContent>
        </Popover>
      ) : <div className="absolute bottom-1 right-2 flex gap-0.5">{actions}</div>)}
    </div>
  );
}

/**
 * 名称搜索始终在顶部；特效网格上方横排分类，带管理操作的 AI 资产列表左侧竖排分类。
 * 分类由调用方持有，`items` 只包含当前分类的条目；搜索词与显示批次留在组件内。
 */
export function AssetBrowser<T>({ categories, category, onCategory, categoriesLabel, searchLabel, searchPlaceholder, noun, items, searchText, card, controls, grid = false, previewOnly = false }: {
  /** 花字、气泡和 AI 字效只显示效果，名称仍用于搜索与读屏。 */
  previewOnly?: boolean;
  /** 特效分类在网格上方横排，AI 资产分类始终在左侧竖排。 */
  grid?: boolean;
  /** 分类相关属性要么全部提供，要么全部省略。 */
  categories?: { value: string; label: string; count: number }[];
  category?: string;
  onCategory?: (value: string) => void;
  categoriesLabel?: string;
  searchLabel: string;
  searchPlaceholder: string;
  /** 空状态文案中的资产称呼，例如“特效”。 */
  noun: string;
  items: T[];
  searchText: (item: T) => string;
  card: (item: T) => AssetCard;
  /** 位于搜索框与网格之间的附加控件，例如作用对象选择与互斥提示。 */
  controls?: ReactNode;
}) {
  const id = useId();
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const query = search.trim().toLocaleLowerCase();
  const options = items.filter((item) => searchText(item).toLocaleLowerCase().includes(query));
  return (
    <>
      <div className="space-y-2">
        <Label htmlFor={`${id}-search`} className="sr-only">{searchLabel}</Label>
        <Input
          id={`${id}-search`}
          type="search"
          placeholder={searchPlaceholder}
          value={search}
          onChange={(event) => { setSearch(event.target.value); setLimit(PAGE_SIZE); }}
          onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
          className="h-8 px-2.5 text-[11px] md:text-[11px]"
        />
      </div>
      <div className={grid ? "space-y-2" : "flex min-w-0 items-start gap-2"}>
        {categories && (
          <ToggleGroup type="single" orientation={grid ? "horizontal" : "vertical"} spacing={1} value={category} onValueChange={(value) => { if (value) { onCategory?.(value); setLimit(PAGE_SIZE); } }} aria-label={categoriesLabel} className={grid ? "grid w-full grid-cols-4" : "flex max-h-96 w-[60px] shrink-0 flex-col items-stretch justify-start overflow-y-auto @min-[1000px]:max-h-[65dvh]"}>
            {categories.map((item) => (
              <ToggleGroupItem key={item.value} value={item.value} className={cn("template-category-pill min-h-7 w-full gap-1 rounded-md border text-[10px] font-normal", grid ? "px-0.5" : "justify-between px-1.5 text-left")}>
                <span className="min-w-0 truncate">{item.label}</span>{" "}<span aria-hidden="true" className="template-category-count sr-only">{item.count}</span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        )}
        <div className="min-w-0 flex-1 space-y-2">
          {controls}
          <div className={grid ? undefined : "max-h-96 overflow-y-auto pr-1 @min-[1000px]:max-h-[65dvh]"}>
            <div className={previewOnly ? "template-asset-previews grid gap-1.5" : grid ? "grid grid-cols-[repeat(auto-fill,minmax(66px,1fr))] gap-1.5" : "flex flex-col gap-1.5"}>
              {options.slice(0, limit).map((item) => {
                const value = card(item);
                return <Card key={value.id} card={value} grid={grid} previewOnly={previewOnly} />;
              })}
            </div>
            {!options.length && <Empty className="p-6 md:p-6"><EmptyHeader><EmptyMedia variant="icon"><SearchX className="size-5" aria-hidden="true" /></EmptyMedia><EmptyDescription role="status" className="text-xs">{query ? `没有匹配的${noun}` : `${categories ? "此分类" : ""}暂无${noun}`}</EmptyDescription></EmptyHeader></Empty>}
            {options.length > limit && <Button type="button" variant="outline" className="mt-2 h-8 w-full text-[11px]" onClick={() => setLimit((value) => value + PAGE_SIZE)}>显示更多</Button>}
          </div>
        </div>
      </div>
    </>
  );
}
