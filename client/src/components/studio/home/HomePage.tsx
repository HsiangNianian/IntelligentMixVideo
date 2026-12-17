/**
 * 主页：页头、创作入口与云端模板网格。
 * 页面只负责排版与把用户操作交给上层；数据、加载状态与对话框由业务容器持有。
 */
import { Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { CreateCards } from "./CreateCards";
import { type SectionState } from "./TemplateSection";
import { IconButton } from "../ui";
import { Icon } from "../icons";
import { Input } from "@/components/ui/input";

interface HomePageProps {
  cloudState: SectionState;
  onCreate: () => void;
  onOpenEffects: () => void;
  onOpenSettings: () => void;
  count: number;
  refreshing: boolean;
  onRefresh: () => void;
  query: string;
  onSearch: (value: string) => void;
  children: React.ReactNode;
}

/** 主页内容最宽 1600px，搜索与刷新相邻；窄窗口时工具栏换行。 */
export function HomePage(props: HomePageProps) {
  const { cloudState, onCreate, onOpenEffects, onOpenSettings, children } = props;
  return (
    <div className="paper-surface mx-auto min-h-full w-full max-w-[1600px] px-4 pb-20 pt-5 sm:px-8 sm:pt-8 xl:px-10">
      <header className="space-y-4">
        <h1>
          <button
            type="button"
            onClick={onCreate}
            className="creation-banner group flex h-28 w-full items-center justify-center gap-3 rounded-2xl text-[21px] font-semibold tracking-wide text-white transition-[filter] hover:brightness-105 active:brightness-95 sm:h-36"
          >
            <span className="grid size-8 place-items-center rounded-[10px] bg-white text-creation-blue shadow-sm transition-transform group-hover:scale-105">
              <Plus aria-hidden="true" className="size-5" strokeWidth={3} />
            </span>
            开始创作
          </button>
        </h1>
        <CreateCards onCreateCloud={onCreate} onOpenEffects={onOpenEffects} />
      </header>

      <div className="mt-7 flex flex-wrap items-center gap-2 border-b border-line pb-3">
        <div className="flex items-center gap-2 max-sm:w-full">
          <h2 className="text-xl font-semibold">我的模板</h2>
          <span aria-label="模板数量" className="rounded-full bg-raised px-2 py-px font-mono text-[11px] tabular-nums text-fg-muted">{props.count}</span>
          <ServiceChip state={cloudState} onClick={onOpenSettings} />
        </div>
        <Input type="search" aria-label="搜索模板名称" placeholder="搜索模板名称" value={props.query} onChange={(event) => props.onSearch(event.target.value)} className="h-9 flex-1 sm:ml-auto sm:max-w-64" />
        <IconButton label="刷新模板及封面" disabled={props.refreshing} onClick={props.onRefresh}>
          <Icon name="restart" className={cn(props.refreshing && "animate-spin")} />
        </IconButton>
      </div>
      <div className="pt-3">{children}</div>
    </div>
  );
}

/** 模板列表旁的连接状态复用列表请求结果，点击打开服务设置。 */
function ServiceChip({ state, onClick }: { state: SectionState; onClick: () => void }) {
  const status = {
    ready: { dot: "bg-success", label: "已连接" },
    loading: { dot: "bg-brand animate-pulse", label: "连接中" },
    error: { dot: "bg-danger", label: "连接失败" },
  }[state];
  return (
    <button
      type="button"
      onClick={onClick}
      aria-haspopup="dialog"
      aria-label={`服务${status.label}，点击打开设置`}
      className="flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs text-fg-muted transition-colors hover:bg-raised hover:text-fg max-sm:ml-auto"
    >
      <span className={cn("size-1.5 rounded-full", status.dot)} />
      <span>{status.label}</span>
    </button>
  );
}
