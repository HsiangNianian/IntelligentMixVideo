/** 主页复用同一份云端列表，按更新时间倒序展示可搜索的模板网格；写入仍走既有存储边界。 */
import { useCallback, useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { Tooltip } from "radix-ui";
import { toast } from "sonner";
import { HomePage as HomeView } from "@/components/studio/home/HomePage";
import { TemplateSection, type SectionState } from "@/components/studio/home/TemplateSection";
import { Button } from "@/components/ui/button";
import { NewTemplateDialog } from "@/components/studio/home/NewTemplateDialog";
import { DeleteTemplateDialog } from "@/components/studio/home/DeleteTemplateDialog";
import { apiBase } from "@/lib/api-base";
import { CoverRevisionConflict, deleteTemplate, getTemplate, hasCoverBlob, listTemplates, publishCover, readTemplateCover, syncLoadedCovers } from "./api";
import { releaseCoverTab, requestCoverTab } from "./coverCapture";
import { needsInitialCover, type Template, type TemplateSummary } from "./model";
import type { EditingState } from "./TemplateWorkspace";

/** 只创建草稿，编辑器保存时才真正写入存储。 */
export type TemplateSelection =
  | { templateId: string }
  | { templateId: null; name: string; description: string };
interface Props {
  onSelect: (selection: TemplateSelection) => void;
  onDelete?: (selection: TemplateSelection) => void;
}

/** 首次读取后在主页逐张补旧封面；切页暂停，回来复用剩余列表，手动刷新同时修复未发布版本。 */
function useTemplateCollection(revision: number, active: boolean) {
  const [templates, setTemplates] = useState<TemplateSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [authorize, setAuthorize] = useState<(() => void) | null>(null);
  const running = useRef<AbortController | null>(null);
  const [batch, setBatch] = useState<{ pending: Set<TemplateSummary>; missing: Set<string>; address: string } | null>(null);
  const address = apiBase();
  const previousAddress = useRef(address);

  const load = useCallback(async (manual = false, publishing?: EditingState["pendingCovers"]) => {
    running.current?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    running.current = controller;
    setBatch(null);
    setAuthorize(null);
    setRefreshing(manual);
    setError("");
    try {
      const items = await listTemplates(signal);
      if (signal.aborted) return;
      setTemplates(items);
      const missing = manual ? await syncLoadedCovers(items) : new Set<string>();
      if (signal.aborted) return;
      // 手动刷新仍读取完整列表，但不重复申请共享或抢占编辑器正在发布的修订。
      const pending = items.filter(item => !item.validation_error
        && publishing?.get(item.template_id) !== (item.cover?.revision ?? item.template_id)
        && (needsInitialCover(item) || (manual
          && (missing.has(item.template_id) || !item.cover?.url || item.cover.revision !== item.cover.publishedRevision))));
      setBatch({ pending: new Set(pending), missing, address });
      if (!pending.length) setRefreshing(false);
    } catch (reason) {
      if (!signal.aborted) {
        setError(reason instanceof Error ? reason.message : "模板列表加载失败");
        setRefreshing(false);
      }
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [address]);

  // 列表只随保存、刷新或服务地址变更而重读；离开主页只取消取图。
  useEffect(() => {
    if (!active) {
      setAuthorize(null); setRefreshing(false);
      return;
    }
    if (!batch || batch.address !== address || !batch.pending.size) return;
    const { pending, missing } = batch;
    const controller = new AbortController();
    const { signal } = controller;
    setRefreshing(true);
    const cached: TemplateSummary[] = [], unchecked: TemplateSummary[] = [];
    const awaitingShare: { item: TemplateSummary; template: Template }[] = [];
    const failures: string[] = [];
    for (const item of pending) {
      if (hasCoverBlob(item.template_id, item.cover?.revision ?? item.template_id)) cached.push(item);
      else unchecked.push(item);
    }

    /** 接受详情中比摘要更新的完整发布。已知同版缺图仍应以原素材补截。 */
    function peerCover(item: TemplateSummary, template: Template) {
      const cover = template.cover;
      if (cover?.url && cover.revision === cover.publishedRevision && !needsInitialCover(template)
        && cover.publishedRevision !== item.cover?.publishedRevision) return cover;
    }

    /** 两个陈列区共用同一次读取，切页后保留未完成的模板。 */
    async function display(item: TemplateSummary, cover: { revision: string; url: string; source?: string }) {
      signal.throwIfAborted();
      setTemplates(current => current.map(row => row.template_id === item.template_id ? { ...row, cover: {
        source: cover.source ?? item.cover?.source ?? "builtin", revision: cover.revision, publishedRevision: cover.revision, url: cover.url,
      } } : row));
      pending.delete(item);
      await readTemplateCover(item.template_id, cover.revision);
    }

    /** 重传缓存，或在取帧前核对实际详情；409 只重读冲突的那一个模板。 */
    async function repair(item: TemplateSummary, prepared?: Template, stream?: MediaStream) {
      if (signal.aborted) return;
      const id = item.template_id;
      const version = item.cover?.revision ?? id;
      try {
        let capture: (() => Promise<Blob>) | undefined;
        if (!hasCoverBlob(id, version)) {
          const template = prepared ?? await getTemplate(id, signal);
          signal.throwIfAborted();
          const peer = peerCover(item, template);
          if (peer) { await display(item, peer); return; }
          if ((template.cover?.revision ?? id) !== version) throw new Error("模板已更新，请再次刷新");
          if (template.cover?.source === "unavailable") throw new Error("请在编辑器选择原视频并保存");
          if (!isTauri() && !stream) { awaitingShare.push({ item, template }); return; }
          capture = async () => (await import("./homeCoverCapture")).captureHomeCover(template, signal, stream);
        }
        const refresh = needsInitialCover(item) || (missing.has(id) && version === item.cover?.publishedRevision);
        const cover = await publishCover(id, version, capture, refresh, signal).catch(async error => {
          if (!(error instanceof CoverRevisionConflict)) throw error;
          const peer = peerCover(item, await getTemplate(id, signal));
          if (!peer) throw error;
          return peer;
        });
        await display(item, cover);
      } catch (reason) {
        if (!signal.aborted) {
          pending.delete(item);
          failures.push(item.name + "：" + (reason instanceof Error ? reason.message : "封面更新失败"));
        }
      }
    }

    /** 用户点击后立即申请共享，整批结束或取消后释放媒体轨道。 */
    async function share() {
      setAuthorize(null);
      setRefreshing(true);
      let stream: MediaStream | undefined;
      try {
        stream = await requestCoverTab();
        for (const { item, template } of awaitingShare) await repair(item, template, stream);
      } catch (reason) {
        failures.push(reason instanceof Error ? reason.message : "封面更新失败");
      } finally {
        releaseCoverTab(stream);
        finish();
      }
    }
    /** 仅当前批次结束刷新提示，并一次展示所有单项失败。 */
    function finish() {
      if (signal.aborted) return;
      setRefreshing(false);
      if (failures.length) toast.error("部分封面更新失败", { description: failures.splice(0).join("；") });
    }
    void (async () => {
      for (const item of [...cached, ...unchecked]) await repair(item);
      finish();
      if (!signal.aborted && awaitingShare.length) setAuthorize(() => share);
    })();
    return () => controller.abort();
  }, [active, batch, address]);

  useEffect(() => {
    if (previousAddress.current !== address) {
      previousAddress.current = address;
      setTemplates([]); setLoading(true);
    }
    let mounted = true;
    // StrictMode 的临时挂载不发请求，只有首次或切换服务时显示首次加载占位。
    queueMicrotask(() => { if (mounted) void load(); });
    return () => { mounted = false; running.current?.abort(); };
  }, [revision, load]);
  return { templates, loading, error, refreshing, authorize, refresh: (): void => { void load(); },
    sync: (publishing?: EditingState["pendingCovers"]) => { void load(true, publishing); } };
}

type Collection = Pick<ReturnType<typeof useTemplateCollection>, "templates" | "loading" | "error" | "refresh">;

/** 真实读取状态映射为视图状态。 */
function sectionState(collection: Collection): SectionState {
  return collection.loading ? "loading" : collection.error ? "error" : "ready";
}

/** 按名称过滤模板并提供卡片操作；删除成功通知编辑区并重新读取列表。 */
export function TemplateCollection({ collection, onCreate, onSelect, onDelete, editing, query = "" }: Props & {
  collection: Collection;
  onCreate: () => void;
  editing?: EditingState | null;
  query?: string;
}) {
  const [deleting, setDeleting] = useState<TemplateSummary | null>(null);
  const sorted = [...collection.templates].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const keyword = query.trim().toLocaleLowerCase();
  const filtered = sorted.filter((template) => template.name.toLocaleLowerCase().includes(keyword));
  const actions = {
    onOpen: (template: TemplateSummary) => onSelect({ templateId: template.template_id }),
    onDelete: setDeleting,
    onCopyId: async (template: TemplateSummary) => { try { await navigator.clipboard.writeText(template.template_id); toast.success("模板 ID 已复制"); } catch { toast.error("复制失败，请稍后重试"); } },
  };
  return <Tooltip.Provider delayDuration={350}>
    <TemplateSection state={sectionState(collection)} templates={filtered} searching={Boolean(keyword)}
      error={collection.error} onRefresh={collection.refresh} onCreate={onCreate} editing={editing} {...actions} />
    <DeleteTemplateDialog target={deleting} onClose={() => setDeleting(null)}
      onDelete={async (template) => { await deleteTemplate(template.template_id); onDelete?.({ templateId: template.template_id }); collection.refresh(); }} />
  </Tooltip.Provider>;
}

/** 新建入口、服务状态与模板网格共用同一次列表读取；支持由外层侧栏受控打开新建对话框。 */
export function TemplateHome({ onSelect, onDelete, onOpenRemotion, onOpenSettings = () => {}, editing, revision = 0, active = true, creating: controlledCreating, onCreatingChange }: Props & {
  onOpenRemotion: () => void;
  onOpenSettings?: () => void;
  editing?: EditingState | null;
  revision?: number;
  active?: boolean;
  creating?: boolean;
  onCreatingChange?: (open: boolean) => void;
}) {
  const cloud = useTemplateCollection(revision, active);
  const [localCreating, setLocalCreating] = useState(false);
  const creating = controlledCreating ?? localCreating;
  const setCreating = onCreatingChange ?? setLocalCreating;
  const [query, setQuery] = useState("");
  const state = sectionState(cloud);
  return <>
    <HomeView cloudState={state} onCreate={() => setCreating(true)} onOpenEffects={onOpenRemotion} onOpenSettings={onOpenSettings}
      count={state === "ready" ? cloud.templates.length : 0} refreshing={cloud.loading || cloud.refreshing} onRefresh={() => cloud.sync(editing?.pendingCovers)} query={query} onSearch={setQuery}>
      {cloud.authorize && <Button type="button" variant="outline" size="sm" onClick={cloud.authorize}>共享当前标签页以补截封面</Button>}
      <TemplateCollection collection={cloud} query={query} onCreate={() => setCreating(true)} onSelect={onSelect} onDelete={onDelete} editing={editing} />
    </HomeView>
    <NewTemplateDialog open={creating} existingNames={cloud.templates.map((template) => template.name)} onClose={() => setCreating(false)} onCreate={({ name, description }) => { onSelect({ templateId: null, name, description }); setCreating(false); }} />
  </>;
}
