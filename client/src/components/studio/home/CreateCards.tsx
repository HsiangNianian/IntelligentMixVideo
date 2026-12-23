/** 主页横幅下的创作入口，分别交给上层打开新建模板弹窗和 AI 字效工作区。 */
import type { ReactNode } from "react";
import { Icon } from "../icons";

interface CreateCardsProps {
  onCreateCloud: () => void;
  onOpenEffects: () => void;
}

/** 两个 Material 3 色调容器入口卡：宽屏纵向配对主横幅，窄屏并排展示，保留完整说明。 */
export function CreateCards({ onCreateCloud, onOpenEffects }: CreateCardsProps) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1">
      <EntryCard
        tone="primary"
        icon={<Icon name="cloud-plus" className="text-entry-cloud" />}
        title="新建云端模板"
        description="与团队共享视频模板"
        onClick={onCreateCloud}
      />
      <EntryCard
        tone="tertiary"
        icon={<Icon name="stars" variant="duotone" className="animate-entry-spark text-entry-spark" />}
        title="AI 生成字效"
        description="用对话生成文字动效"
        onClick={onOpenEffects}
      />
    </div>
  );
}

/** 整张卡片使用 Material 3 色调表面（Primary / Tertiary Container），悬停轻抬升并滑动箭头。 */
function EntryCard({ tone, icon, title, description, onClick }: {
  tone: "primary" | "tertiary";
  icon: ReactNode;
  title: string;
  description: string;
  onClick: () => void;
}) {
  const surface = tone === "primary"
    ? "bg-brand-soft/45 hover:bg-brand-soft/70 text-brand-soft-fg"
    : "bg-tertiary-soft/65 hover:bg-tertiary-soft text-tertiary-soft-fg";
  const badge = tone === "primary"
    ? "bg-surface/90 text-entry-cloud shadow-xs"
    : "bg-surface/90 text-entry-spark shadow-xs";
  return (
    <button
      type="button"
      aria-label={title}
      onClick={onClick}
      className={`group flex min-w-0 items-center gap-4 rounded-[24px] px-5 py-4 text-left transition-[transform,background-color,box-shadow] duration-200 ease-emphasized hover:-translate-y-0.5 hover:shadow-sm motion-reduce:transition-none ${surface}`}
    >
      <span className={`grid size-12 shrink-0 place-items-center rounded-2xl [&_svg]:size-6 ${badge}`}>{icon}</span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-base font-semibold text-fg">{title}</span>
        <span className="text-sm text-fg-muted">{description}</span>
      </span>
      <Icon name="arrow-right" className="ml-auto size-4 shrink-0 text-fg-muted transition-transform duration-200 ease-emphasized group-hover:translate-x-1" />
    </button>
  );
}
