/** 纸面工作室侧栏：宽屏显示图标与文字，窄屏收紧；保留草稿提示、主题、设置及开场标志锚点。 */
import { cn } from "@/lib/utils";
import { Icon, type IconName } from "./icons";
import { LogoMark } from "./Logo";
import { PulseDot, Tooltip } from "./ui";
import { ThemeToggle } from "@/components/ThemeToggle";

export type Page = "home" | "editor" | "effects" | "fonts" | "playground";

/** 导航项与正式客户端的工作区一一对应。 */
const items: { page: Page; label: string; icon: IconName }[] = [
  { page: "home", label: "主页", icon: "home-smile-angle" },
  { page: "editor", label: "模板编辑", icon: "clapperboard-edit" },
  { page: "effects", label: "AI 字效", icon: "stars" },
  { page: "fonts", label: "字体库", icon: "text-square" },
  { page: "playground", label: "操练场", icon: "layers-minimalistic" },
];

interface RailProps {
  page: Page;
  onNavigate: (page: Page) => void;
  onSettings: () => void;
  editing: string | null;
  dirty: boolean;
  version: string;
  /** 开场播放期间隐藏标志，结束后由开场标志飞到此锚点。 */
  logoHidden?: boolean;
}

/** aria-current 标记当前位置；模板编辑固定使用窄导航，其他页面按窗口宽度展开，不在导航中修改业务状态。 */
export function Rail({ page, onNavigate, onSettings, editing, dirty, version, logoHidden }: RailProps) {
  const compact = page === "editor";
  return (
    <nav aria-label="主导航" className={cn("@container/rail flex h-dvh shrink-0 flex-col border-r border-line",
      compact ? "w-[68px] gap-3 overflow-y-auto bg-rail px-1 py-2" : "paper-surface w-[76px] bg-rail px-2 py-5 xl:w-52 xl:px-5")}>
      {!compact && <div className="mb-8 flex h-16 items-center justify-center gap-2 border-b border-line @min-[110px]/rail:justify-start">
        <span data-splash-target aria-label="IMV" className={cn("flex size-14 shrink-0 items-center justify-center", logoHidden && "opacity-0")}>
          <LogoMark className="size-14" />
        </span>
        <span aria-label="IMV" className="sketch-text hidden text-[28px] leading-9 @min-[110px]/rail:inline-block">IMV</span>
      </div>}
      <ul className="flex flex-col gap-3">
        {items.map(({ page: target, label, icon }) => {
          const active = page === target;
          const item = (
            <button type="button" aria-label={label} aria-current={active ? "page" : undefined} onClick={() => onNavigate(target)}
              className={cn("group relative flex min-h-12 w-full flex-col items-center justify-center gap-1 border-l-2 py-2 transition-colors @min-[110px]/rail:flex-row @min-[110px]/rail:justify-start @min-[110px]/rail:gap-3 @min-[110px]/rail:px-3", compact && "rounded-md border-l-0", active ? "border-fg bg-fg/5 text-fg" : "border-transparent text-fg-muted hover:bg-fg/5 hover:text-fg")}>
              <span className="relative shrink-0">
                <Icon name={icon} className="size-5" />
                {target === "editor" && editing !== null && dirty && <PulseDot className="absolute -right-1 -top-1 text-warning ring-2 ring-rail" />}
              </span>
              <span className="font-serif text-[10px] @min-[110px]/rail:text-[13px]">{label}</span>
            </button>
          );
          return <li key={target}>{target === "editor" ? <Tooltip side="right" label={editing ? `正在编辑「${editing}」${dirty ? " · 有未保存的修改" : ""}` : "还没有打开模板"}>{item}</Tooltip> : item}</li>;
        })}
      </ul>
      <div className="mt-auto flex flex-col items-center gap-3 border-t border-line pt-4">
        <ThemeToggle />
        <button type="button" aria-haspopup="dialog" onClick={onSettings} className="flex w-full flex-col items-center justify-center gap-1 py-2 text-fg-muted hover:text-fg @min-[110px]/rail:flex-row @min-[110px]/rail:justify-start @min-[110px]/rail:gap-3 @min-[110px]/rail:px-3">
          <Icon name="settings" className="size-5" /><span className="text-[10px] @min-[110px]/rail:font-serif @min-[110px]/rail:text-base">设置</span>
        </button>
        <span className="font-mono text-[10px] text-fg-subtle">v{version}</span>
      </div>
    </nav>
  );
}
