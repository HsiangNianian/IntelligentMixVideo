/** 主页模板网格按传入顺序展示封面与摘要，处理加载、失败、空列表和搜索无结果状态。 */
import type { ReactNode } from "react";
import { Icon } from "../icons";
import { Button } from "../ui";
import type { TemplateSummary } from "../types";
import { TemplateCard, TemplateCardSkeleton } from "./TemplateCard";

export type SectionState = "ready" | "loading" | "error";

/** 加载占位与模板卡片共用列宽，避免封面载入时重新排版；卡片保持宽松比例，防止底部元信息折行。 */
const templateGrid = "grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-[repeat(auto-fill,minmax(160px,1fr))] sm:gap-x-5 sm:gap-y-7";

interface SectionProps {
  state: SectionState;
  templates: TemplateSummary[];
  error?: string;
  onRefresh: () => void;
  onCreate: () => void;
  searching: boolean;
  editing?: { id: string | null; dirty: boolean; pendingCovers?: ReadonlyMap<string, string> } | null;
  onOpen: (template: TemplateSummary) => void;
  onDelete: (template: TemplateSummary) => void;
  onCopyId: (template: TemplateSummary) => void;
}

/** 搜索无结果时保留搜索提示，普通空列表提供新建入口。 */
export function TemplateSection({ state, templates, searching, error, onRefresh, onCreate, editing, onOpen, onDelete, onCopyId }: SectionProps) {
  const empty = !searching && templates.length === 0;
  return (
    <section aria-label={state === "ready" ? "全部模板" : "模板列表"} className="space-y-4">
      {state === "error" && (
        <Notice icon={<Icon name="cloud-cross" variant="duotone" />} title="云端模板读取失败" action={<Button size="sm" onClick={onRefresh}><Icon name="restart" />重试</Button>}>
          <span className="font-mono text-xs text-fg-muted">{error}</span>
        </Notice>
      )}

      {state === "ready" && empty && (
        <div className="flex flex-col items-center rounded-2xl border border-dashed border-line-strong px-6 py-10 text-center">
          <EmptyFrames />
          <p className="mt-5 text-sm font-medium">还没有云端模板</p>
          <p className="mt-1 max-w-sm text-[13px] text-fg-muted">新建一个模板并保存后，团队里的每个人都能使用。</p>
          <Button size="sm" variant="secondary" className="mt-5" onClick={onCreate}><Icon name="add-circle" />新建云端模板</Button>
        </div>
      )}

      {state === "loading" && <div className={templateGrid}>
        <span role="status" className="sr-only">正在读取云端模板</span>
        {Array.from({ length: 6 }, (_, index) => <TemplateCardSkeleton key={index} />)}
      </div>}
      {state === "ready" && !empty && <>
        <div className={searching ? "flex items-center justify-between gap-3" : "sr-only"}>
          <h3 className="sketch-text text-xl">{searching ? "搜索结果" : "全部模板"}</h3>
          <span role="status" className="text-xs text-muted-foreground">共 {templates.length} 个模板</span>
        </div>
        {templates.length === 0 ? <p className="py-12 text-center text-sm text-muted-foreground">没有找到匹配的模板，请换个名称试试。</p> : <div className={templateGrid}>
          {templates.map((template) => <div key={template.template_id} className="min-w-0">
            <TemplateCard template={template} editing={template.template_id === editing?.id} dirty={editing?.dirty ?? false}
              updatingCover={editing?.pendingCovers?.get(template.template_id) === (template.cover?.revision ?? template.template_id)}
              onOpen={() => onOpen(template)} onDelete={() => onDelete(template)} onCopyId={() => onCopyId(template)} />
            <div className="mt-2.5 space-y-1 px-0.5">
              <h4 title={template.name} className="truncate text-[13.5px] font-medium leading-5 text-fg">{template.name}</h4>
              {template.description && (
                <p title={template.description} className="truncate text-xs leading-4 text-fg-muted">{template.description}</p>
              )}
              <div className="flex items-center justify-between gap-2 whitespace-nowrap text-[11px] tabular-nums text-fg-subtle">
                <span className="font-mono">{template.updated_at.slice(0, 10)}</span>
                {typeof template.track_count === "number" && <span>{template.track_count} 个图层</span>}
              </div>
            </div>
          </div>)}
        </div>}
      </>}
    </section>
  );
}

/** 读取失败提示条：红色调，右侧放重试按钮。 */
function Notice({ icon, title, action, children }: { icon: ReactNode; title: string; action: ReactNode; children: ReactNode }) {
  return (
    <div role="alert" className="flex items-start gap-4 rounded-2xl border border-danger/25 bg-danger/[0.06] px-5 py-4">
      <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-danger/15 text-danger [&_svg]:size-[18px]">{icon}</span>
      <div className="min-w-0 flex-1 text-[13px] leading-relaxed text-fg-muted">
        <p className="text-sm font-medium text-fg">{title}</p>
        <div className="mt-0.5">{children}</div>
      </div>
      <div className="self-center">{action}</div>
    </div>
  );
}

/** 空列表插画：三张错落的空白竖屏画框。 */
function EmptyFrames() {
  return (
    <span aria-hidden="true" className="relative flex h-16 w-24 items-end justify-center">
      <span className="absolute h-14 w-10 -translate-x-6 -rotate-[10deg] rounded-md border border-line-strong bg-surface" />
      <span className="absolute h-14 w-10 translate-x-6 rotate-[10deg] rounded-md border border-line-strong bg-surface" />
      <span className="relative flex h-16 w-11 items-center justify-center rounded-md border border-line-strong bg-raised text-fg-subtle">
        <Icon name="add-circle" className="size-4" />
      </span>
    </span>
  );
}
