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

/** 端侧叠加入口的平台与调试模式判定输入（供单测注入环境）。 */
export interface OverlayVisibilityEnv {
  dev?: boolean;
  imvDebug?: string;
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
}

/** 仅移动端（Android / iOS 含 iPadOS）或开发调试模式（DEV / IMV_DEBUG=true）展示「端侧叠加」入口。 */
export function isClientOverlayEnabled(env?: OverlayVisibilityEnv): boolean {
  const dev = env?.dev ?? Boolean(import.meta.env.DEV);
  const imvDebug = env?.imvDebug ?? import.meta.env.IMV_DEBUG;
  if (dev || imvDebug === "true") return true;
  const ua = env?.userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  const platform = env?.platform ?? (typeof navigator !== "undefined" ? navigator.platform : "");
  const maxTouchPoints = env?.maxTouchPoints ?? (typeof navigator !== "undefined" ? navigator.maxTouchPoints : 0);
  return /android|iphone|ipad|ipod/i.test(ua) || (platform === "MacIntel" && maxTouchPoints > 1);
}

interface RailProps {
  onNavigate: (page: Page) => void;
  editing: string | null;
  dirty: boolean;
  version: string;
  showOverlay?: boolean;
}

/** 侧栏仅在主页挂载，切换工作区由外层页面处理；桌面正式版隐藏端侧叠加入口。 */
export function Rail({ onNavigate, editing, dirty, version, showOverlay = isClientOverlayEnabled() }: RailProps) {
  const visibleItems = showOverlay ? items : items.filter(({ page }) => page !== "overlay");
  return (
    <nav aria-label="主导航" className="@container/rail paper-surface flex h-full w-[76px] shrink-0 flex-col border-r border-line bg-rail px-2 py-5 xl:w-52 xl:px-5">
      <ul className="flex flex-col gap-3">
        {visibleItems.map(({ page: target, label, icon }) => {
          const active = target === "home";
          const item = (
            <button type="button" aria-label={label} aria-current={active ? "page" : undefined} onClick={() => onNavigate(target)}
              className={cn("group relative flex min-h-12 w-full flex-col items-center justify-center gap-1 border-l-2 py-2 transition-colors @min-[110px]/rail:flex-row @min-[110px]/rail:justify-start @min-[110px]/rail:gap-3 @min-[110px]/rail:px-3", active ? "border-fg bg-fg/5 text-fg" : "border-transparent text-fg-muted hover:bg-fg/5 hover:text-fg")}>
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
        <span className="font-mono text-[10px] text-fg-subtle">v{version}</span>
      </div>
    </nav>
  );
}
