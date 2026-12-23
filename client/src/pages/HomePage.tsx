/** 正式客户端工作室：导航切换时保留编辑草稿、播放器和会话订阅。 */
import { lazy, Suspense, useEffect, useState } from "react";
import { recovery, restored } from "@/features/updates/recovery";
import { UpdateLifecycle } from "@/features/updates/ClientUpdate";
import { Tooltip } from "radix-ui";
import { TitleBar } from "@/components/studio/TitleBar";
import { Rail, isClientOverlayEnabled, type Page } from "@/components/studio/Rail";
import { SettingsDialog } from "@/features/settings/SettingsDialog";
import { TemplateWorkspace, type EditingState } from "@/features/templates/TemplateWorkspace";
import { TemplateHome, type TemplateSelection } from "@/features/templates/TemplateHome";
import { RemotionWorkspace } from "@/features/remotion_templates/RemotionWorkspace";
import { FontLibrary } from "@/features/fonts/FontLibrary";
import { PlaygroundWorkspace } from "@/features/video_composition/PlaygroundWorkspace";
import { cn } from "@/lib/utils";
import { APP_VERSION } from "@/lib/version";

/** 端侧透明叠加工作区依赖 Remotion 与 WebCodecs 打包器，按需分包加载以避免增大首屏主包体积。 */
const ClientOverlayWorkspace = lazy(() =>
  import("@/features/client_overlay/ClientOverlayWorkspace").then((module) => ({
    default: module.ClientOverlayWorkspace,
  })),
);

/** 子工作区在顶栏面包屑展示的当前位置名称，主页不重复展示第二级。 */
const pageLabels: Record<Exclude<Page, "home">, string> = {
  editor: "模板编辑",
  effects: "AI 字效",
  fonts: "字体库",
  playground: "操练场",
  overlay: "端侧叠加",
};

/** 保留主页列表和工作区草稿，模板成功保存后才更新列表版本。 */
export default function HomePage({ logoHidden = false, showOverlay = isClientOverlayEnabled() }: { logoHidden?: boolean; showOverlay?: boolean }) {
  const [page, setPage] = useState<Page>(() => restored.workspace === "library" ? "editor" : restored.workspace === "remotion" ? "effects" : restored.workspace === "fonts" ? "fonts" : restored.workspace === "playground" ? "playground" : restored.workspace === "overlay" && showOverlay ? "overlay" : "home");
  const [opened, setOpened] = useState({ home: page === "home", editor: !!restored.template || restored.workspace === "library", effects: !!restored.remotionWork || restored.workspace === "remotion" });
  const [selection, setSelection] = useState<TemplateSelection | null>(restored.template ?? null);
  const [deletedTemplate, setDeletedTemplate] = useState<TemplateSelection | null>(null);
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [hasOpenRequest, setHasOpenRequest] = useState(false);
  const [templateRevision, setTemplateRevision] = useState(0);
  const [review, setReview] = useState<{ panel?: string }>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [creatingTemplate, setCreatingTemplate] = useState(false);
  const [playgroundOpened, setPlaygroundOpened] = useState(restored.workspace === "playground");
  const [overlayOpened, setOverlayOpened] = useState(showOverlay && restored.workspace === "overlay");
  // 沿用已发布更新快照的工作区标识，重启后恢复模板与会话位置。
  useEffect(() => { recovery.workspace = page === "editor" ? "library" : page === "effects" ? "remotion" : page; }, [page]);
  function navigate(next: Page, preserveSelection = false) {
    if (next === "overlay" && !showOverlay) return;
    // 首次读取或等待重试时还没有草稿，侧栏应恢复原来的编辑器。
    if (next === "editor" && !preserveSelection && !editing && !hasOpenRequest) {
      setCreatingTemplate(true);
      return;
    }
    if (next === "home" || next === "editor" || next === "effects") setOpened((value) => ({ ...value, [next]: true }));
    if (next === "playground") setPlaygroundOpened(true);
    if (next === "overlay") setOverlayOpened(true);
    setPage(next);
  }
  return <Tooltip.Provider delayDuration={350}>
    <div className="flex h-dvh flex-col overflow-hidden bg-rail text-fg">
      <TitleBar logoHidden={logoHidden} location={page === "home" ? undefined : pageLabels[page]} title={page === "editor" ? editing?.name : undefined} onHome={() => navigate("home")} onSettings={() => setSettingsOpen(true)} />
      <div className="flex min-h-0 flex-1">
        {page === "home" && <Rail onNavigate={navigate} editing={editing?.name ?? null} dirty={editing?.dirty ?? false} version={APP_VERSION} showOverlay={showOverlay} />}
        <main className={cn("min-w-0 flex-1 overflow-auto bg-canvas", page === "home" && "rounded-tl-[24px]")}>
          <div hidden={page !== "home"} className="h-full">{opened.home && <TemplateHome active={page === "home" && !settingsOpen} revision={templateRevision} creating={creatingTemplate} onCreatingChange={setCreatingTemplate} onDelete={setDeletedTemplate} editing={editing} onOpenSettings={() => setSettingsOpen(true)} onSelect={(next) => { setSelection(next); navigate("editor", true); }} onOpenRemotion={() => navigate("effects")} />}</div>
          <div data-update-workspace="editor" hidden={page !== "editor"} className="h-full">{opened.editor && <TemplateWorkspace selection={selection} deletedTemplate={deletedTemplate} onHome={() => navigate("home")} onOpenRemotion={() => navigate("effects")} onEditingState={setEditing} onOpenRequestChange={setHasOpenRequest} onSaved={() => setTemplateRevision((value) => value + 1)} active={page === "editor" && !settingsOpen} />}</div>
          <div data-update-workspace="effects" hidden={page !== "effects"} className="h-full">{opened.effects && <RemotionWorkspace review={review} />}</div>
          <div hidden={page !== "playground"} className="h-full">{playgroundOpened && <PlaygroundWorkspace active={page === "playground"} />}</div>
          <div hidden={page !== "overlay"} className="h-full">
            {overlayOpened && (
              <Suspense fallback={<div className="p-6 text-xs text-fg-muted">正在加载端侧叠加工作区…</div>}>
                <ClientOverlayWorkspace />
              </Suspense>
            )}
          </div>
          {page === "fonts" && <FontLibrary />}
        </main>
      </div>
      <UpdateLifecycle onReview={field => {
        if (field.closest('[role="dialog"]')) return;
        setSettingsOpen(false);
        const workspace = field.closest<HTMLElement>('[data-update-workspace]')?.dataset.updateWorkspace;
        if (workspace === "editor" || workspace === "effects") navigate(workspace);
        if (workspace === "effects") setReview({ panel: field.dataset.updatePanel });
      }} />
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
    </div>
  </Tooltip.Provider>;
}
