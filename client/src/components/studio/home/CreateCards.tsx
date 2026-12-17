/** 主页横幅下的创作入口，分别交给上层打开新建模板弹窗和 AI 字效工作区。 */
import type { ReactNode } from "react";
import { Icon } from "../icons";

interface CreateCardsProps {
  onCreateCloud: () => void;
  onOpenEffects: () => void;
}

/** 两个入口等宽并排，窄窗口改为单列，保留完整说明。 */
export function CreateCards({ onCreateCloud, onOpenEffects }: CreateCardsProps) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 sm:gap-4">
      <EntryCard
        icon={<Icon name="cloud-plus" className="text-entry-cloud" />}
        title="新建云端模板"
        description="与团队共享视频模板"
        onClick={onCreateCloud}
      />
      <EntryCard
        icon={<Icon name="stars" variant="duotone" className="animate-entry-spark text-entry-spark" />}
        title="AI 生成字效"
        description="用对话生成文字动效"
        onClick={onOpenEffects}
      />
    </div>
  );
}

/** 整张卡片可点击，右侧箭头在悬停时提示进入。 */
function EntryCard({ icon, title, description, onClick }: {
  icon: ReactNode;
  title: string;
  description: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={title}
      onClick={onClick}
      className="group flex min-w-0 items-center gap-3 rounded-2xl border border-line bg-surface px-4 py-5 text-left transition-colors hover:border-line-strong hover:bg-raised lg:gap-4 lg:px-6"
    >
      <span className="grid size-11 shrink-0 place-items-center rounded-[14px] bg-hover [&_svg]:size-6">{icon}</span>
      <span className="flex flex-col gap-1">
        <span className="text-[15px] font-semibold">{title}</span>
        <span className="text-sm text-fg-muted">{description}</span>
      </span>
      <Icon name="arrow-right" className="ml-auto size-4 shrink-0 text-fg-subtle transition-transform group-hover:translate-x-1" />
    </button>
  );
}
