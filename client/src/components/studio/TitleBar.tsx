/** 主窗口自绘顶栏。空白区由 Tauri 负责拖动与双击，浏览器仅展示应用操作。 */
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ChevronRight, Copy, Minus, Square, X } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { Hint } from "@/components/Hint";
import { Icon } from "./icons";
import { LogoMark } from "./Logo";

/** 监听窗口大小变化，同步系统快捷键和双击引起的最大化状态。 */
function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    const sync = async () => {
      try { setMaximized(await getCurrentWindow().isMaximized()); } catch { /* 窗口尚未就绪，下次调整时重试。 */ }
    };
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);
  // 操作标识保持不变，让切换最大化状态后的按钮保留键盘焦点。
  const controls = [
    { action: "minimize", label: "最小化", icon: <Minus size={15} /> },
    { action: "toggleMaximize", label: maximized ? "还原" : "最大化", icon: maximized ? <Copy size={13} /> : <Square size={13} /> },
    { action: "close", label: "关闭窗口", icon: <X size={16} /> },
  ] as const;
  return <>
    <span className="pointer-events-none mx-1 h-3 w-px bg-line-strong" />
    {controls.map(({ label, icon, action }) => (
      <Hint key={action} label={label} side="bottom">
        <button type="button" aria-label={label} onClick={() => getCurrentWindow()[action]()}
          className={cn("grid h-full w-9 place-items-center", action === "close" ? "hover:bg-danger hover:text-white" : "hover:bg-hover")}>
          {icon}
        </button>
      </Hint>
    ))}
  </>;
}

/** 主页和编辑页共用品牌、当前位置面包屑与窗口操作。服务启动期间仅提供窗口控制。 */
export function TitleBar({ title, location, logoHidden, onHome, onSettings }: {
  title?: string;
  /** 当前所在工作区名称；主页时不传或传 undefined，子工作区显示「主页 › 当前位置」提醒用户可点击主页返回切换。 */
  location?: string;
  logoHidden?: boolean;
  onHome?: () => void;
  onSettings?: () => void;
}) {
  const inWorkspace = Boolean(location);
  return <header aria-label="窗口标题栏" data-tauri-drag-region className="relative flex h-11 shrink-0 select-none items-center bg-rail pl-4 text-fg">
    <span data-splash-target className="pointer-events-none flex shrink-0 items-center gap-2 text-sm font-semibold tracking-tight">
      <LogoMark className={logoHidden ? "size-6 opacity-0" : "size-6"} />IMV
    </span>
    {onHome && (
      <nav aria-label="当前位置" className="ml-3 flex min-w-0 items-center gap-1.5">
        <span aria-hidden="true" className="h-3.5 w-px bg-line-strong" />
        <Hint label={inWorkspace ? "返回主页切换工作区" : "当前位于主页"} side="bottom">
          <button
            type="button"
            aria-label="返回主页"
            onClick={onHome}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors",
              inWorkspace
                ? "bg-surface/85 text-fg-muted ring-1 ring-line hover:bg-hover hover:text-fg dark:bg-raised/85"
                : "text-fg hover:bg-hover",
            )}
          >
            <Icon name="home-smile-angle" className="size-3.5" />
            <span>主页</span>
          </button>
        </Hint>
        {location && (
          <>
            <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-fg-subtle" />
            <span aria-current="page" className="inline-flex h-7 items-center truncate rounded-full bg-brand-soft/65 px-2.5 text-xs font-medium text-brand-soft-fg">
              {location}
            </span>
          </>
        )}
      </nav>
    )}
    {title && <span className="pointer-events-none absolute inset-x-72 truncate text-center text-xs font-medium text-fg-muted max-lg:hidden">{title}</span>}
    <div className="ml-auto flex h-full shrink-0 items-center pr-1.5">
      {onSettings && <Hint label="设置" side="bottom">
        <button type="button" aria-label="设置" aria-haspopup="dialog" onClick={onSettings} className="mr-1 grid size-8 place-items-center rounded-full text-fg-muted transition-colors hover:bg-hover hover:text-fg"><Icon name="settings" className="size-4" /></button>
      </Hint>}
      {isTauri() && <WindowControls />}
    </div>
  </header>;
}
