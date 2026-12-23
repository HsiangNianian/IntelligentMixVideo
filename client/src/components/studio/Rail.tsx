/** 主页侧栏：宽屏显示图标与文字，窄屏收紧；保留草稿提示与主题切换。 */
import { cn } from "@/lib/utils";
import { Icon, type IconName } from "./icons";
import { PulseDot, Tooltip } from "./ui";
import { ThemeToggle } from "@/components/ThemeToggle";

export type Page = "home" | "editor" | "effects" | "fonts" | "playground" | "overlay";

/** 导航项与正式客户端的工作区一一对应。 */
const items: { page: Page; label: string; icon: IconName }[] = [
  { page: "home", label: "主页", icon: "home-smile-angle" },
  { page: "editor", label: "模板编辑", icon: "clapperboard-edit" },
  { page: "effects", label: "AI 字效", icon: "stars" },
  { page: "fonts", label: "字体库", icon: "text-square" },
  { page: "playground", label: "操练场", icon: "layers-minimalistic" },
  { page: "overlay", label: "端侧叠加", icon: "video-frame-play-vertical" },
];

/** 仅 Debug 模式（`IMV_DEBUG=true`）展示「端侧叠加」入口，桌面与移动正式版均隐藏。 */
export function isClientOverlayEnabled(imvDebug: string | undefined = import.meta.env.IMV_DEBUG): boolean {
  return imvDebug === "true";
}

interface RailProps {
  onNavigate: (page: Page) => void;
  editing: string | null;
  dirty: boolean;
  version: string;
  showOverlay?: boolean;
}

/** 侧栏仅在主页挂载，切换工作区由外层页面处理；非 Debug 模式隐藏端侧叠加入口。 */
export function Rail({ onNavigate, editing, dirty, version, showOverlay = isClientOverlayEnabled() }: RailProps) {
  const visibleItems = showOverlay ? items : items.filter(({ page }) => page !== "overlay");
  return (
    <nav aria-label="主导航" className="@container/rail flex h-full w-[80px] shrink-0 flex-col bg-rail px-2.5 pb-5 pt-3 xl:w-56 xl:px-3.5">
      <ul className="flex flex-col gap-1.5">
        {visibleItems.map(({ page: target, label, icon }) => {
          const active = target === "home";
          const item = (
            <button type="button" aria-label={label} aria-current={active ? "page" : undefined} onClick={() => onNavigate(target)}
              className={cn(
                "group relative flex min-h-11 w-full flex-col items-center justify-center gap-1 rounded-2xl px-1.5 py-2 transition-[background-color,color] duration-200 ease-emphasized motion-reduce:transition-none @min-[110px]/rail:min-h-10 @min-[110px]/rail:flex-row @min-[110px]/rail:justify-start @min-[110px]/rail:gap-3 @min-[110px]/rail:rounded-full @min-[110px]/rail:px-3.5",
                active
                  ? "text-brand-soft-fg @min-[110px]/rail:bg-brand-soft @min-[110px]/rail:font-semibold"
                  : "text-fg-muted hover:bg-hover/70 hover:text-fg",
              )}>
              <span className={cn(
                "relative flex h-7 w-12 shrink-0 items-center justify-center rounded-full transition-colors duration-200 ease-emphasized @min-[110px]/rail:h-auto @min-[110px]/rail:w-auto @min-[110px]/rail:bg-transparent",
                active ? "bg-brand-soft text-brand" : "group-hover:bg-hover @min-[110px]/rail:group-hover:bg-transparent",
              )}>
                <Icon name={icon} className="size-5" />
                {target === "editor" && editing !== null && dirty && <PulseDot className="absolute -right-0.5 -top-0.5 text-warning ring-2 ring-rail @min-[110px]/rail:-right-1 @min-[110px]/rail:-top-1" />}
              </span>
              <span className="text-[11px] font-medium @min-[110px]/rail:text-[13px]">{label}</span>
            </button>
          );
          return <li key={target}>{target === "editor" ? <Tooltip side="right" label={editing ? `正在编辑「${editing}」${dirty ? " · 有未保存的修改" : ""}` : "还没有打开模板"}>{item}</Tooltip> : item}</li>;
        })}
      </ul>
      <div className="mt-auto flex flex-col items-center gap-1 border-t border-line pt-3 @min-[110px]/rail:flex-row @min-[110px]/rail:justify-between @min-[110px]/rail:px-2">
        <ThemeToggle />
        <span className="font-mono text-[11px] text-fg-subtle">v{version}</span>
      </div>
    </nav>
  );
}
