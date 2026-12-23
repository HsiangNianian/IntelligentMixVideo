/** 侧栏主题切换：沿用 imv.theme 保存选择，首帧恢复由 index.html 完成。 */
import { useState } from "react";
import { Moon, Sun } from "lucide-react";

/** 仅展示直观的主题图标并保留无障碍名称「主题」与悬停说明；存储不可用时仍可在当前窗口切换。 */
export function ThemeToggle() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  const label = dark ? "切换到亮色主题" : "切换到暗色主题";
  const Icon = dark ? Moon : Sun;

  function toggle() {
    const next = !dark;
    document.documentElement.classList.toggle("dark", next);
    try { localStorage.setItem("imv.theme", next ? "dark" : "light"); } catch { /* 当前窗口仍使用所选主题。 */ }
    setDark(next);
  }

  return (
    <button
      type="button"
      aria-label="主题"
      aria-pressed={dark}
      title={label}
      onClick={toggle}
      className="grid size-8 shrink-0 place-items-center rounded-full text-fg-muted transition-colors hover:bg-hover hover:text-fg"
    >
      <Icon className="size-[18px]" strokeWidth={1.75} aria-hidden="true" />
      <span className="sr-only">主题</span>
    </button>
  );
}
