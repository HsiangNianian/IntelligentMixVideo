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

/** 主页内容最宽 1600px，以 Material 3 表面容器、高辨识度创作横幅与胶囊搜索栏组织工作台。 */
export function HomePage(props: HomePageProps) {
  const { cloudState, onCreate, onOpenEffects, onOpenSettings, children } = props;
  return (
    <div className="mx-auto min-h-full w-full max-w-[1600px] px-4 pb-20 pt-5 sm:px-8 sm:pt-7 xl:px-10">
      <header className="space-y-5">
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
          <h1 className="flex">
            <button
              type="button"
              aria-label="开始创作"
              onClick={onCreate}
              className="creation-banner group relative flex min-h-36 w-full flex-col justify-between overflow-hidden rounded-[28px] p-6 text-left text-white transition-[transform,filter,box-shadow] duration-200 ease-emphasized hover:-translate-y-0.5 hover:brightness-[1.04] active:translate-y-0 motion-reduce:transition-none sm:min-h-44 sm:p-7"
            >
              <span className="inline-flex w-fit items-center gap-1.5 rounded-full bg-white/18 px-3 py-1 text-xs font-medium tracking-wide text-white/95 backdrop-blur-sm">
                IntelligentMix Studio
              </span>
              <span className="mt-4 flex flex-wrap items-end justify-between gap-4">
                <span className="space-y-1">
                  <span className="block text-2xl font-semibold tracking-tight sm:text-[28px]">开始创作</span>
                  <span className="block text-sm font-normal text-white/85">编排云端模板、动态字幕与 AI 视觉特效</span>
                </span>
                <span className="inline-flex h-11 shrink-0 items-center gap-2 rounded-full bg-white px-5 text-sm font-semibold text-creation-blue shadow-sm transition-transform duration-200 ease-emphasized group-hover:scale-[1.03]">
                  <Plus aria-hidden="true" className="size-4" strokeWidth={2.75} />
                  新建模板
                </span>
              </span>
            </button>
          </h1>
          <CreateCards onCreateCloud={onCreate} onOpenEffects={onOpenEffects} />
        </div>
      </header>

      <section className="mt-8 rounded-[28px] bg-surface p-5 shadow-xs sm:p-6">
        <div className="flex flex-wrap items-center gap-3 pb-5">
          <div className="flex items-center gap-2.5 max-sm:w-full">
            <h2 className="text-xl font-semibold tracking-tight">我的模板</h2>
            <span aria-label="模板数量" className="rounded-full bg-brand-soft/75 px-2.5 py-0.5 font-mono text-xs font-medium tabular-nums text-brand-soft-fg">{props.count}</span>
            <ServiceChip state={cloudState} onClick={onOpenSettings} />
          </div>
          <Input type="search" aria-label="搜索模板名称" placeholder="搜索模板名称…" value={props.query} onChange={(event) => props.onSearch(event.target.value)} className="h-10 flex-1 rounded-full border-transparent bg-raised px-4 text-sm shadow-none focus-visible:border-brand/40 focus-visible:bg-surface sm:ml-auto sm:max-w-72" />
          <IconButton label="刷新模板及封面" className="size-10 bg-raised text-fg-muted hover:bg-hover hover:text-fg" disabled={props.refreshing} onClick={props.onRefresh}>
            <Icon name="restart" className={cn(props.refreshing && "animate-spin")} />
          </IconButton>
        </div>
        <div>{children}</div>
      </section>
    </div>
  );
}

/** 模板列表旁的连接状态复用列表请求结果，点击打开服务设置。 */
function ServiceChip({ state, onClick }: { state: SectionState; onClick: () => void }) {
  const status = {
    ready: { dot: "bg-success", pill: "bg-success/10 text-success hover:bg-success/15", label: "已连接" },
    loading: { dot: "bg-brand animate-pulse", pill: "bg-brand-soft/60 text-brand-soft-fg", label: "连接中" },
    error: { dot: "bg-danger", pill: "bg-danger/10 text-danger hover:bg-danger/15", label: "连接失败" },
  }[state];
  return (
    <button
      type="button"
      onClick={onClick}
      aria-haspopup="dialog"
      aria-label={`服务${status.label}，点击打开设置`}
      className={cn("flex h-7 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors max-sm:ml-auto", status.pill)}
    >
      <span className={cn("size-1.5 rounded-full", status.dot)} />
      <span>{status.label}</span>
    </button>
  );
}
