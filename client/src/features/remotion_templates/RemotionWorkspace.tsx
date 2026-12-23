/** Remotion 工作区组合聊天、代码、预览和参数；服务状态与当前会话独立，后台会话定时同步，页面卸载时清理。 */
import { useEffect, useRef, useState } from "react";
import { Wand2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { capabilities } from "./api";
import { ChatPanel } from "./ChatPanel";
import { compositionSummary, fixedCompositionSummary } from "./composition";
import { WorkspacePanels } from "./WorkspacePanels";
import { useTemplateVersions } from "./useTemplateVersions";
import { ParametersPanel } from "./ParametersPanel";
import { PreviewPanel } from "./PreviewPanel";
import { useWorkHistory } from "./useWorkHistory";
import { HistorySidebar } from "./HistorySidebar";
import { useTemplateSession } from "./useTemplateSession";
import { useBackgroundSync } from "./backgroundSync";
import { listSprites, publishSprite, watchCatalog } from "@/features/sprites/api";
import type { SpriteAsset } from "@/features/sprites/model";
import type { SpriteKind } from "@/generated/imv/sprite/v1/sprite_pb";
import { defaultKind, PUBLISH_KINDS, publishChoice } from "./spriteChoice";

/** 保存方式：默认覆盖本会话上次保存的资产，也可以另存为新资产。 */
type SaveMode = "overwrite" | "new";

/** 服务端因为关键词默认值未关闭而拒绝保存资产时，发布说明以这句话开头；此时也可以请 Agent 生成修复后的新版本。 */
const KEYWORD_DEFAULTS_ERROR = "关键词参数的默认值必须是关闭状态";
/** 请 Agent 修复旧版本的聊天指令：保留外观，把七个关键词参数的默认值恢复为关闭（由模板按摆放设置）。 */
const KEYWORD_REPAIR = "这个版本的关键词参数默认值不是关闭状态，无法保存到资产。请保持现有外观，重新生成一个版本，并把七个关键词参数的默认值恢复为关闭（关键词为空、加粗/斜体/下划线/删除线关闭、关键词颜色为空、关键词字号为 0）。";

/** 宽屏左右分栏，小屏切换聊天和预览但保留会话与播放器实例。 */
export function RemotionWorkspace({ review }: { review?: { panel?: string } } = {}) {
  const history = useWorkHistory();
  const session = useTemplateSession(history.refresh);
  useBackgroundSync(session.openWork, history.refresh);
  const catalog = useTemplateVersions(session.workId, session.version);
  const viewed = session.previewVersion ?? session.version;
  const historical = !!session.previewVersion;
  const [previewBusy, setPreviewBusy] = useState(false);
  const [mobile, setMobile] = useState("chat");
  useEffect(() => { if (review?.panel) setMobile(review.panel === "chat" ? "chat" : "preview"); }, [review]);
  const [serviceError, setServiceError] = useState("");
  const [check, setCheck] = useState(0);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState("");
  const publishScope = useRef({ active: true, pending: false });
  // 版本卡片下拉改选的资产分类，按版本 ID 记录：版本列表刷新重建对象或聊天重新挂载都不会改回默认值。
  const [kinds, setKinds] = useState<Record<string, SpriteKind>>({});
  const [savedKinds, setSavedKinds] = useState<Record<string, SpriteKind>>({});
  // 目录随共享资产的改名、保存和删除更新；名称草稿独立保存，后台更新不覆盖用户输入。
  const [assets, setAssets] = useState<SpriteAsset[] | null>(null);
  const [assetError, setAssetError] = useState("");
  const [assetName, setAssetName] = useState("");
  const refreshAssets = useRef<(() => void) | null>(null);
  const activeWork = useRef(session.workId);
  activeWork.current = session.workId;
  const [saveMode, setSaveMode] = useState<SaveMode>("overwrite");
  const [savedMode, setSavedMode] = useState<SaveMode>("overwrite");
  // 只保留最近一次目录读取；保存回执之后再刷新会取消旧读取，防止迟到目录把新名称换回去。
  useEffect(() => {
    let controller: AbortController | undefined;
    setAssets(null);
    setAssetError("");
    setSaveMode("overwrite");
    setSavedMode("overwrite");
    setAssetName("");
    if (!session.workId) return;
    /** 目录更新失败保留已有条目并提示重试，不能因读取失败把覆盖保存变成新建。 */
    function refresh() {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      void listSprites(request.signal).then(
        (items) => { if (!request.signal.aborted) { setAssets(items); setAssetError(""); } },
        () => { if (!request.signal.aborted) setAssetError("资产目录读取失败，请重试后保存。"); },
      );
    }
    refreshAssets.current = refresh;
    refresh();
    const stop = watchCatalog(refresh);
    window.addEventListener("focus", refresh);
    return () => {
      controller?.abort();
      stop();
      window.removeEventListener("focus", refresh);
      refreshAssets.current = null;
    };
  }, [session.workId]);
  /** 本会话保存过的资产：目录按发布时间倒序，取最新的一条作为默认覆盖目标。 */
  const workVersions = new Set(catalog.versions.map((item) => item.id));
  const overwriteTarget = assets?.find((asset) => !!asset.sourceVersionId && workVersions.has(asset.sourceVersionId)) ?? null;
  const targetKindLabel = overwriteTarget ? PUBLISH_KINDS.find((item) => item.kind === overwriteTarget.kind)?.label : undefined;
  // 用户显式为当前版本改选的分类；没有改选时覆盖沿用资产自己的分类，改选了其他分类则只能另存为新资产。
  const chosenKind = viewed ? kinds[viewed.id] : undefined;
  const kindConflict = !!overwriteTarget && chosenKind !== undefined && chosenKind !== overwriteTarget.kind;
  const overwriting = saveMode === "overwrite" && !!overwriteTarget && !kindConflict;
  // 切换预览后只展示当前版本的保存反馈，迟到响应不能覆盖新版本的状态。
  useEffect(() => {
    const scope = { active: true, pending: false };
    publishScope.current = scope;
    setPublishing(false);
    setPublishError("");
    return () => { scope.active = false; };
  }, [viewed?.id]);
  useEffect(() => {
    const controller = new AbortController();
    void capabilities(controller.signal)
      .then((result) => {
        if (!controller.signal.aborted)
          setServiceError(
            result.models_configured
              ? ""
              : "字效模型尚未就绪，请在设置中填写 Remotion Agent 配置后点击重新连接。",
          );
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setServiceError(
            error instanceof Error ? error.message : "无法连接字效服务。",
          );
      });
    return () => controller.abort();
  }, [check]);
  const unresolved =
    !!session.job && ["queued", "running"].includes(session.job.status);
  const pending =
    session.deleting ||
    session.loading ||
    !!session.busy ||
    unresolved ||
    session.retryMode === "read";
  const locked = pending || previewBusy || session.previewLoading;
  /**
   * 顶栏保存当前预览版本：默认覆盖本会话上次保存的资产，切换为另存时再新建。
   * 覆盖沿用目标资产的分类、画布与文字字段，只发布已保存参数；失败由用户显式重试。
   */
  async function saveAsset() {
    const scope = publishScope.current;
    if (!viewed || locked || session.dirty || scope.pending || assets === null || assetError) return;
    scope.pending = true;
    setPublishing(true);
    setPublishError("");
    const target = overwriting ? overwriteTarget : null;
    const work = session.workId;
    try {
      const kind = target?.kind ?? kinds[viewed.id] ?? defaultKind(viewed.spec.sprite?.kind);
      const asset = await publishSprite(viewed.id, publishChoice(viewed, kind), target?.id, assetName);
      if (activeWork.current === work) {
        setSavedKinds((current) => ({ ...current, [viewed.id]: kinds[viewed.id] ?? defaultKind(viewed.spec.sprite?.kind) }));
        setAssets((current) => [asset, ...(current ?? []).filter((item) => item.id !== asset.id)]);
        refreshAssets.current?.();
      }
      if (scope.active) {
        setAssetName("");
        setSavedMode(saveMode);
        toast.success(target
          ? `已覆盖资产「${asset.name}」，引用它的模板将使用新版本。`
          : `已保存到资产「${asset.name}」，可在云端模板的 AI 资产中添加。`);
      }
    } catch (reason) {
      if (scope.active) setPublishError(reason instanceof Error ? reason.message : "保存资产失败，请重试。");
    } finally {
      scope.pending = false;
      if (scope.active) setPublishing(false);
    }
  }
  // 聊天输入（含附图）被锁定的原因与恢复时机；为空表示可以发送和上传。
  const inputLock = serviceError
    ? "字效服务尚未就绪，重新连接成功后可发送消息和上传图片。"
    : session.deleting
      ? "会话正在删除，无法继续发送消息或上传图片。"
      : session.loading || session.retryMode === "read"
        ? "会话恢复后可发送消息和上传图片。"
        : session.busy || unresolved
          ? "当前任务完成或停止后，可继续发送消息和上传图片。"
          : historical
            ? "正在查看历史版本，返回最新版本后可发送消息和上传图片。"
            : session.dirty
              ? "参数修改尚未保存，保存或撤销后可发送消息和上传图片。"
              : previewBusy || session.previewLoading
                ? "预览加载完成后可发送消息和上传图片。"
                : "";
  return (
    <div className="studio-effects flex h-full min-h-0 flex-col bg-canvas">
      {serviceError && (
        <div
          role="alert"
          className="flex items-center justify-between rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-2 text-sm"
        >
          <span>{serviceError}</span>
          <Button variant="ghost" size="sm" onClick={() => setCheck(check + 1)}>
            重新连接
          </Button>
        </div>
      )}
      {session.error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-lg border px-4 py-2 text-sm"
        >
          <span>{session.error}</span>
          {session.retryMode && (
            <Button
              variant="outline"
              size="sm"
              disabled={!session.canRecover}
              onClick={session.retry}
            >
              {session.retryMode === "read"
                ? "刷新任务"
                : session.retryMode === "version"
                  ? "重新读取结果"
                  : "重试任务"}
            </Button>
          )}
        </div>
      )}
      {publishError && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-sm">
          <p role="alert" className="min-w-0 flex-1 text-destructive">{publishError}</p>
          {!historical && !locked && !session.dirty && publishError.startsWith(KEYWORD_DEFAULTS_ERROR) && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                // 只有成功开始入队才关闭原发布错误；被会话锁或历史状态拦住时保留原因供用户处理。
                if (session.send(KEYWORD_REPAIR)) setPublishError("");
                else setPublishError("现在无法让 Agent 修复，请完成当前任务或先返回最新版本后重试。");
              }}
            >
              让 Agent 修复
            </Button>
          )}
        </div>
      )}
      {assetError && <div role="alert" className="border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-sm text-destructive">
        {assetError}<Button variant="ghost" size="sm" onClick={() => refreshAssets.current?.()}>重试资产目录</Button>
      </div>}
      <Tabs value={mobile} onValueChange={setMobile} className="lg:hidden">
        <TabsList aria-label="工作区面板">
          <TabsTrigger value="chat">聊天</TabsTrigger>
          <TabsTrigger value="preview">预览与参数</TabsTrigger>
        </TabsList>
      </Tabs>
      <WorkspacePanels
        action={
          <div className="flex max-w-[calc(100vw-6rem)] items-center gap-1.5">
            <Input data-update-draft={assetName || saveMode !== savedMode ? "AI 字效 · 资产保存设置" : undefined} aria-label="资产名称" value={assetName} onChange={(event) => setAssetName(event.target.value)}
              placeholder={overwriting ? overwriteTarget.name : "资产名称（选填）"} maxLength={100}
              title={overwriting ? `留空保留「${overwriteTarget.name}」` : `留空使用 AI 名称「${viewed?.spec.name ?? ""}」`}
              disabled={!viewed || locked || publishing} className="h-8 w-40 max-w-[30vw] rounded-full px-3.5 text-xs" />
            {overwriteTarget && (
              <Select value={overwriting ? "overwrite" : "new"} onValueChange={(value) => setSaveMode(value as SaveMode)} disabled={locked || publishing}>
                <SelectTrigger size="sm" aria-label="保存方式" className="h-8 min-w-0 w-40 max-w-[30vw] rounded-full text-xs" title={`覆盖保存沿用资产「${overwriteTarget.name}」的分类（${targetKindLabel ?? "未知"}）与画布`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="overwrite" disabled={kindConflict}>覆盖「{overwriteTarget.name}」</SelectItem>
                  <SelectItem value="new">另存为新资产</SelectItem>
                </SelectContent>
              </Select>
            )}
            <Button size="sm" disabled={!viewed || locked || session.dirty || publishing || assets === null || !!assetError} onClick={() => void saveAsset()}
              title={session.dirty ? "请先保存或撤销参数修改" : viewed ? (overwriting ? `用当前预览 V${viewed.number} 覆盖资产「${overwriteTarget?.name}」` : `保存当前预览 V${viewed.number} 为新资产`) : "生成成功后可保存资产"}>
              <Wand2 className="size-3.5" />{publishing ? "保存中…" : "保存资产"}
            </Button>
          </div>
        }
        mobile={mobile}
        reviewParameters={review?.panel === "parameters" ? review : undefined}
        onNew={session.reset}
        status={
          session.connection === "reconnecting"
            ? <span role="status">连接中断，正在恢复更新；后台任务继续运行。</span>
            : session.connection === "connecting"
              ? <span role="status">正在恢复会话…</span>
              : null
        }
        history={(onCollapse, mobileTrigger) =>
          <HistorySidebar
            items={history.items}
            selected={session.workId}
            loading={history.loading}
            error={history.error}
            onSelect={session.select}
            onRefresh={history.refresh}
            onNew={session.reset}
            onCollapse={onCollapse}
            mobileTrigger={mobileTrigger}
            dirty={session.dirty}
            onDelete={async (id) => {
              await session.deleteWork(id);
              history.remove(id);
            }}
          />
        }
        chat={
          <ChatPanel
            key={`chat-${session.key}`}
            workTitle={history.items.find(item => item.id === session.workId)?.title}
            messages={session.messages}
            job={session.job}
            jobs={session.jobs}
            versions={catalog.versions}
            latestVersionId={session.version?.id}
            previewVersionId={viewed?.id}
            code={session.code}
            versionDisabled={pending || session.dirty}
            previewDisabled={pending}
            onPreviewVersion={session.selectVersion}
            versionKinds={kinds}
            savedVersionKinds={savedKinds}
            onVersionKindChange={(id, kind) => setKinds((current) => ({ ...current, [id]: kind }))}
            versionNotice={
              catalog.error ? (
                <div role="alert" className="text-xs text-destructive">
                  {catalog.error}
                  <Button variant="ghost" size="sm" onClick={catalog.retry}>
                    重试历史版本
                  </Button>
                </div>
              ) : undefined
            }
            hasOlder={!!session.nextBefore}
            olderLoading={session.olderLoading}
            onOlder={() => void session.older()}
            busy={!!session.busy}
            disabled={!!inputLock}
            disabledReason={inputLock}
            canStop={unresolved && !session.deleting}
            first={!session.workId}
            configuration={
              !session.workId ? (
                <p
                  className="ml-auto truncate rounded-full bg-raised px-2.5 py-0.5 font-mono text-[11px] font-normal tabular-nums text-fg-muted"
                  aria-label="生成配置"
                >
                  {fixedCompositionSummary()}
                </p>
              ) : session.version ? (
                <p
                  className="ml-auto truncate rounded-full bg-raised px-2.5 py-0.5 font-mono text-[11px] font-normal tabular-nums text-fg-muted"
                  aria-label="成功版本配置"
                >
                  {compositionSummary(session.version.spec.composition)}
                </p>
              ) : undefined
            }
            onSend={(text, images, start) => {
              if (!locked && !session.dirty) session.send(text, images, start);
            }}
            onStop={() => void session.stop()}
            draft={session.draft}
          />
        }
        preview={
          <div className="flex h-full min-h-0 flex-col gap-3">
            {(historical || session.previewLoading || session.previewError) && (
              <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-primary/15 bg-accent/50 px-3 py-2 text-xs">
                <span className="flex-1" role="status">
                  {session.previewLoading
                    ? "正在读取版本…"
                    : session.previewError ||
                      `正在查看 V${viewed?.number} · 历史版本只读`}
                </span>
                {session.version && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => session.selectVersion(session.version!.id)}
                  >
                    返回最新版本
                  </Button>
                )}
              </div>
            )}
            <div className="flex min-h-0 flex-1 flex-col">
              <PreviewPanel
                key={`preview-${session.key}`}
                version={viewed}
                values={
                  historical ? viewed!.candidate.default_config : session.values
                }
                pending={pending || session.previewLoading}
                onBusyChange={setPreviewBusy}
              />

            </div>
          </div>
        }
        parameters={
              <ParametersPanel
                version={viewed}
                values={
                  historical ? viewed!.candidate.default_config : session.values
                }
                disabled={
                  locked ||
                  historical ||
                  session.job?.status === "needs_input" ||
                  session.retryMode === "read"
                }
                pending={locked}
                dirty={!historical && session.dirty}
                readOnly={historical}
                saving={session.busy === "parameters"}
                submitted={unresolved && session.busy === "parameters"}
                onSave={() => {
                  if (!locked) session.saveParameters();
                }}
                onDiscard={() => {
                  if (!locked) session.discardParameters();
                }}
                onChange={(key, value) => {
                  if (!locked) session.change(key, value);
                }}
              />
        }
      />
      <Dialog
        open={!!session.navigation}
        onOpenChange={(open) => {
          if (!open) session.resolveNavigation("cancel");
        }}
      >
        <DialogContent showCloseButton={!session.busy && !session.loading}>
          <DialogHeader>
            <DialogTitle>参数尚未保存</DialogTitle>
            <DialogDescription>
              保存配置后切换，或放弃本地修改。取消将继续编辑当前视图。
            </DialogDescription>
          </DialogHeader>
          {session.error && (
            <p role="alert" className="text-sm text-destructive">
              {session.error}
            </p>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={!!session.busy || session.loading}
              onClick={() => session.resolveNavigation("cancel")}
            >
              取消
            </Button>
            <Button
              variant="outline"
              disabled={!!session.busy || session.loading}
              onClick={() => session.resolveNavigation("discard")}
            >
              放弃修改并切换
            </Button>
            <Button
              disabled={locked || session.retryMode === "read"}
              onClick={() => session.resolveNavigation("save")}
            >
              {session.navigation?.saving ? "正在保存…" : "保存并切换"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
