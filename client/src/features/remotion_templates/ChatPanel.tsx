/** 当前会话的聊天展示与输入；每条消息最多附 4 张参考图（点击选择、拖入或粘贴），只作为生成参考，预览 URL 随组件卸载释放。 */
import { cn } from "@/lib/utils";
import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowUp, ImagePlus, Square, X } from "lucide-react";
import { Icon } from "@/components/studio/icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Hint } from "@/components/Hint";
import { Textarea } from "@/components/ui/textarea";
import { image as localImage } from "./localSessions";
import { FIXED_COMPOSITION } from "./composition";
import { DurationPicker } from "./DurationPicker";
import { LineCountPicker } from "./LineCountPicker";
import { LoopRounds } from "./LoopRounds";
import { TaskStatus } from "./TaskStatus";
import { VersionCard } from "./VersionCard";
import { MAX_MESSAGE_IMAGES, type ChatMessage, type Job, type NewWork, type SessionJob, type Version } from "./model";
import type { Draft } from "./useTemplateSession";
import type { SpriteKind } from "@/generated/imv/sprite/v1/sprite_pb";
import { LogoMark } from "@/components/studio/Logo";
import { LoaderGooeyBlobs } from "@/components/ui/loaders-gooey-blobs";
import { AnimatePresence, motion } from "motion/react";

/** 匹配行内加粗、行内代码或 6 位十六进制色值，用于让 AI 回复里的关键信息一目了然。 */
const INLINE_TOKEN = /(\*\*[^*\n]+\*\*|`[^`\n]+`|#[0-9A-Fa-f]{6}\b)/g;

/** 渲染单行中的加粗、代码与色值小圆点；保留原始文本内容以兼容搜索与断言。 */
function renderInline(line: string): ReactNode[] {
  return line.split(INLINE_TOKEN).filter(Boolean).map((part, index) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={index} className="font-semibold text-fg">{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return <code key={index} className="rounded-md bg-surface/90 px-1.5 py-0.5 font-mono text-[12px] text-fg ring-1 ring-line/70">{part.slice(1, -1)}</code>;
    }
    if (/^#[0-9A-Fa-f]{6}$/.test(part)) {
      return (
        <span key={index} className="mx-0.5 inline-flex items-center gap-1 rounded-full bg-surface/90 px-1.5 py-0.5 align-baseline font-mono text-[11.5px] leading-none text-fg ring-1 ring-line/70">
          <span aria-hidden="true" className="inline-block size-2.5 shrink-0 rounded-full ring-1 ring-black/15 dark:ring-white/20" style={{ backgroundColor: part }} />
          {part}
        </span>
      );
    }
    return <Fragment key={index}>{part}</Fragment>;
  });
}

/** 将 AI 回复按段落与条目列表轻量结构化展示，不引入重型 Markdown 依赖。 */
function AssistantText({ text }: { text: string }) {
  type ListBlock = { kind: "ol" | "ul"; items: string[] };
  const blocks: ({ kind: "paragraph"; lines: string[]; lead?: boolean } | ListBlock)[] = [];
  let list: ListBlock | null = null;
  let paragraph: string[] | null = null;
  const flushParagraph = (lead = false) => {
    if (paragraph?.length) blocks.push({ kind: "paragraph", lines: paragraph, lead });
    paragraph = null;
  };
  const flushList = () => {
    if (list) blocks.push(list);
    list = null;
  };
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    const bullet = trimmed.match(/^(?:([-•*])\s+|\d+[.)]\s+|\d+、\s*)(.+)$/);
    if (!trimmed) {
      flushParagraph();
      flushList();
    } else if (bullet) {
      if (paragraph?.length === 1 && /[:：]$/.test(paragraph[0])) flushParagraph(true);
      else flushParagraph();
      // 编号可能不连续，也可能用于后续选择。保留原文，避免浏览器从 1 重新编号。
      const kind = bullet[1] ? "ul" : "ol";
      if (list && list.kind !== kind) flushList();
      (list ??= { kind, items: [] }).items.push(kind === "ol" ? trimmed : bullet[2]);
    } else {
      flushList();
      (paragraph ??= []).push(trimmed);
    }
  }
  flushParagraph();
  flushList();

  return (
    <div className="space-y-2.5 break-words text-[13.5px] leading-relaxed text-fg/90">
      {blocks.map((block, index) =>
        block.kind !== "paragraph" ? (
          <block.kind key={index} className="list-none space-y-1.5 pl-0.5">
            {block.items.map((item, itemIndex) => (
              <li key={itemIndex} className="flex items-start gap-2">
                {block.kind === "ul" && <span aria-hidden="true" className="mt-2 size-1.5 shrink-0 rounded-full bg-brand/70" />}
                <span className="min-w-0 flex-1">{renderInline(item)}</span>
              </li>
            ))}
          </block.kind>
        ) : (
          <p key={index} className={cn("whitespace-pre-wrap", block.lead && "pt-0.5 text-xs font-semibold text-fg")}>
            {block.lines.map((line, lineIndex) => (
              <Fragment key={lineIndex}>
                {lineIndex > 0 && <br />}
                {renderInline(line)}
              </Fragment>
            ))}
          </p>
        ),
      )}
    </div>
  );
}

/** 本地图片预览不上传到第三方，替换文件和清空会话时清理 object URL。 */
function ReferenceImage({ file }: { file: File }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const value = URL.createObjectURL(file);
    setUrl(value);
    return () => URL.revokeObjectURL(value);
  }, [file]);
  return (
    <img
      src={url || undefined}
      alt={`参考图片：${file.name}`}
      className="max-h-32 max-w-full rounded-lg object-contain"
    />
  );
}

/** 历史图片读 SQLite/IndexedDB，兼容旧图片的一次迁移；取消和卸载释放 URL。 */
function StoredReferenceImage({ id }: { id: string }) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    let value = "";
    void localImage(id).then((bytes) => {
      if (!active) return;
      value = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
      setUrl(value);
    }).catch((error: unknown) => { if (active) setError(error instanceof Error ? error.message : "图片读取失败"); });
    return () => { active = false; if (value) URL.revokeObjectURL(value); };
  }, [id]);
  return error ? <span role="alert" className="text-xs text-destructive">{error}</span> :
    <img src={url || undefined} alt="历史参考图片" className="max-h-32 max-w-full rounded-lg object-contain" />;
}

/** 发送、图片和停止操作由工作区的统一任务锁控制；disabledReason 说明锁定原因与恢复时机。 */
interface Props {
  messages: ChatMessage[];
  busy: boolean;
  disabled: boolean;
  disabledReason?: string;
  canStop: boolean;
  first: boolean;
  /** 首条消息另带预览时长、行数、关键词字效和双语选择；之后的消息不带。 */
  onSend: (text: string, images: File[], start?: NewWork) => void;
  onStop: () => void;
  draft?: Draft | null;
  workTitle?: string;
  job?: Job | SessionJob | null;
  jobs?: Record<string, SessionJob>;
  hasOlder?: boolean;
  olderLoading?: boolean;
  onOlder?: () => void;
  configuration?: ReactNode;
  versions?: Version[];
  latestVersionId?: string;
  previewVersionId?: string;
  code?: string;
  versionDisabled?: boolean;
  previewDisabled?: boolean;
  onPreviewVersion?: (id: string) => void;
  /** 用户改选过的资产分类（按版本 ID）；未改选的版本卡片显示 Agent 判断的分类。 */
  versionKinds?: Record<string, SpriteKind>;
  /** 已保存的分类用于区分尚未发布的选择，更新清单可定位对应版本。 */
  savedVersionKinds?: Record<string, SpriteKind>;
  onVersionKindChange?: (id: string, kind: SpriteKind) => void;
  versionNotice?: ReactNode;
}
/** 只渲染公开消息；输入支持中文组合输入，Shift+Enter 换行，Enter 发送。 */
export function ChatPanel({
  messages,
  busy,
  disabled,
  disabledReason,
  canStop,
  first,
  onSend,
  onStop,
  draft,
  workTitle = "新会话",
  job,
  jobs = {},
  hasOlder,
  olderLoading,
  onOlder,
  configuration,
  versions = [],
  latestVersionId,
  previewVersionId,
  code,
  versionDisabled = false,
  previewDisabled = false,
  onPreviewVersion,
  versionKinds,
  savedVersionKinds,
  onVersionKindChange,
  versionNotice,
}: Props) {
  const [text, setText] = useState("");
  const [images, setImages] = useState<File[]>([]);
  const [error, setError] = useState("");
  const [frames, setFrames] = useState<number | null>(FIXED_COMPOSITION.duration_in_frames);
  const [keywordEffect, setKeywordEffect] = useState(false);
  const [lineCount, setLineCount] = useState<NewWork["lineCount"]>(null);
  const [bilingual, setBilingual] = useState(false);
  const switchId = useId();
  const [dragging, setDragging] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const picker = useRef<HTMLInputElement>(null);
  // 成功任务通过稳定结果 ID 绑定卡片；旧消息缺少任务链路时仍在末尾保留版本入口。
  const anchors = new Map<string, string>();
  for (const message of messages) {
    const versionId = message.job_id
      ? jobs[message.job_id]?.result_version_id
      : null;
    if (versionId && (message.role === "assistant" || !anchors.has(versionId)))
      anchors.set(versionId, message.id);
  }
  /** 选择、拖放与粘贴共用：逐张校验格式与大小，合规的按顺序追加，每条最多 MAX_MESSAGE_IMAGES 张；锁定时不附图（输入区下方常驻锁定原因）。 */
  function attach(files: File[]) {
    if (disabled || !files.length) return;
    const valid = files.filter(
      (file) =>
        ["image/png", "image/jpeg", "image/webp"].includes(file.type) &&
        file.size <= 10 * 1024 * 1024,
    );
    const room = Math.max(MAX_MESSAGE_IMAGES - images.length, 0);
    if (valid.length && room) setImages([...images, ...valid.slice(0, room)]);
    setError(
      valid.length < files.length
        ? "请选择不超过 10 MiB 的 PNG、JPEG 或 WebP 图片。"
        : valid.length > room
          ? `每条消息最多附 ${MAX_MESSAGE_IMAGES} 张参考图片。`
          : "",
    );
  }
  /** 代码、预览与选择各自绑定版本，不能从当前草稿推导历史内容。 */
  function resultCard(version: Version) {
    return (
      <VersionCard
        key={version.id}
        version={version}
        code={version.id === latestVersionId ? code : undefined}
        selected={version.id === previewVersionId}
        latest={version.id === latestVersionId}
        disabled={versionDisabled}
        previewDisabled={previewDisabled}
        onPreview={() => onPreviewVersion?.(version.id)}
        kind={versionKinds?.[version.id]}
        savedKind={savedVersionKinds?.[version.id]}
        onKindChange={(kind) => onVersionKindChange?.(version.id, kind)}
      />
    );
  }
  // 未送达的草稿在渲染时直接回到输入框，与错误提示同一次提交，不出现空输入的中间帧；等待期间已输入的新内容优先保留。
  const [restored, setRestored] = useState(draft?.id);
  if (draft && draft.id !== restored) {
    setRestored(draft.id);
    setText((current) => current || draft.text);
    setImages((current) => (current.length ? current : draft.images));
  }
  // 历史分页只在头部插入消息；末尾新增回复才跟随到底部。
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "nearest" });
  }, [messages.at(-1)?.id, busy]);
  // 阶段和版本目录可能晚于消息到达；仅跟随底部时补滚动，避免打断历史阅读。
  const phaseCount = job && "progress" in job ? job.progress?.length : 0;
  useEffect(() => {
    if (following.current) end.current?.scrollIntoView?.({ block: "nearest" });
  }, [job?.id, phaseCount, versions.at(-1)?.id, versions.length]);
  /** 按钮与 Enter 共用防重复入口；等待期间保留文字草稿。 */
  function send() {
    if (disabled || (!text.trim() && !images.length) || (first && frames === null)) return;
    onSend(text, images, first ? { durationInFrames: frames!, keywordEffect, lineCount, bilingual } : undefined);
    setText("");
    setImages([]);
    setError("");
  }
  /** 开启双语时将奇数行补成完整的中英组；自动选择和已有偶数行保持不变。 */
  function changeBilingual(enabled: boolean) {
    setBilingual(enabled);
    if (enabled) setLineCount((count) => count === 1 ? 2 : count === 3 ? 4 : count);
  }
  return (
    <section
      aria-label="字效聊天"
      className="studio-chat flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-surface"
    >
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-5 text-sm font-medium">
        <Icon name="stars" variant="duotone" className="size-4 shrink-0 text-entry-spark" />
        <span className="shrink-0">创作对话</span>
        {configuration ?? (
          <span className="ml-auto rounded-full bg-raised px-2.5 py-0.5 text-xs font-normal text-fg-muted">
            当前会话
          </span>
        )}
      </div>
      {job && "created_at" in job && !job.progress?.length && (
        <TaskStatus job={job} />
      )}
      <div
        role="log"
        aria-label="聊天消息"
        aria-live="polite"
        className={cn(
          "studio-chat-log min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-5",
          messages.length ? "space-y-5" : "flex flex-col",
        )}
        onScroll={(event) => {
          const log = event.currentTarget;
          following.current =
            log.scrollHeight - log.scrollTop - log.clientHeight < 60;
        }}
      >
        {hasOlder && (
          <Button
            variant="ghost"
            className="w-full"
            disabled={olderLoading}
            onClick={onOlder}
          >
            {olderLoading ? "正在加载…" : "加载更早消息"}
          </Button>
        )}
        {!messages.length && (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 py-4 text-center">
            <LogoMark className="mb-1 size-12" />
            <h2 aria-label="把想法，变成画面" className="text-[19px] font-semibold tracking-tight text-fg">把想法，变成画面</h2>
            <p className="max-w-72 text-xs leading-relaxed text-fg-muted">
              描述文字、颜色、位置和出场方式，也可以上传、拖入或粘贴参考图片。
            </p>
          </div>
        )}
        {versionNotice}
        {messages.map((message, index) => (
          <Fragment key={message.id}>
            <div
              key={message.id}
              className={cn(
                "flex",
                message.role === "user" ? "justify-end" : "justify-start",
              )}
            >
              <div
                className={cn(
                  "space-y-2.5 rounded-2xl text-sm leading-6",
                  message.role === "user"
                    ? "max-w-[88%] rounded-br-md bg-brand-soft/65 px-4 py-3 text-brand-soft-fg"
                    : "w-full rounded-tl-md border border-line/80 bg-raised/55 px-4 py-3.5 text-fg",
                )}
              >
                {message.role === "assistant" ? (
                  <div className="flex items-center justify-between gap-2 border-b border-line/60 pb-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-fg">
                      <span className="flex size-5 items-center justify-center rounded-full bg-entry-spark-soft text-entry-spark" aria-hidden="true">
                        <Icon name="stars" variant="duotone" className="size-3" />
                      </span>
                      AI 助手
                    </span>
                    {message.created_at && (
                      <time
                        dateTime={message.created_at}
                        className="font-mono text-[10.5px] tabular-nums text-fg-subtle"
                      >
                        {new Date(message.created_at).toLocaleString("zh-CN")}
                      </time>
                    )}
                  </div>
                ) : (
                  message.created_at && (
                    <time
                      dateTime={message.created_at}
                      className="block font-mono text-[10px] tabular-nums text-brand-soft-fg/70"
                    >
                      {new Date(message.created_at).toLocaleString("zh-CN")}
                    </time>
                  )
                )}
                {!!(message.images?.length || message.image_asset_ids?.length) && (
                  <div className="flex flex-wrap gap-2">
                    {message.images?.map((file, index) => (
                      <ReferenceImage key={index} file={file} />
                    ))}
                    {message.image_asset_ids?.map((id) => (
                      <StoredReferenceImage key={id} id={id} />
                    ))}
                  </div>
                )}
                {message.role === "assistant" ? (
                  <AssistantText text={message.text || "请参考这张图片制作字效。"} />
                ) : (
                  <p className="whitespace-pre-wrap break-words">
                    {message.text || "请参考这张图片制作字效。"}
                  </p>
                )}
                {/* 最新回复里的建议方向：点选即作为下一条指令发送，与输入框发送同样受任务锁约束。 */}
                {message.role === "assistant" && !!message.suggestions?.length && index === messages.length - 1 && (
                  <div className="space-y-1.5 border-t border-line/60 pt-2.5">
                    <p className="text-[11px] font-medium text-fg-subtle">继续微调</p>
                    <div className="flex flex-wrap gap-1.5" aria-label="可选的修改方向">
                      {message.suggestions.map((suggestion) => (
                        <Button
                          key={suggestion}
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-auto min-w-0 max-w-full shrink whitespace-normal wrap-anywhere rounded-full border-line bg-surface px-3 py-1 text-left text-xs font-normal text-fg-muted hover:border-brand/40 hover:bg-brand-soft/45 hover:text-brand-soft-fg"
                          disabled={disabled}
                          onClick={() => onSend(suggestion, [])}
                        >
                          {suggestion}
                        </Button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
            {message.job_id &&
            jobs[message.job_id]?.progress?.length &&
            messages.findIndex((item) => item.job_id === message.job_id) ===
              index ? (
              <TaskStatus job={jobs[message.job_id]} />
            ) : null}
            {message.job_id &&
            jobs[message.job_id]?.rounds?.length &&
            messages.findIndex((item) => item.job_id === message.job_id) ===
              index ? (
              <LoopRounds job={jobs[message.job_id]} />
            ) : null}
            {versions
              .filter((version) => anchors.get(version.id) === message.id)
              .map(resultCard)}
          </Fragment>
        ))}
        {versions.filter((version) => !anchors.has(version.id)).map(resultCard)}
        {job &&
          "created_at" in job &&
          !!job.progress?.length &&
          !messages.some((message) => message.job_id === job.id) && (
            <TaskStatus job={job} />
          )}
        {job &&
          "created_at" in job &&
          !!job.rounds?.length &&
          !messages.some((message) => message.job_id === job.id) && (
            <LoopRounds job={job} />
          )}
        {busy && !phaseCount && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <LoaderGooeyBlobs size={6} />
            正在处理…
          </div>
        )}
        <div ref={end} />
      </div>
      {/* 输入区接受拖入或粘贴参考图：拖放始终阻止浏览器默认打开文件，避免离开应用；未锁定时附图并显示遮罩。粘贴只截获图片，文字照常输入。 */}
      <form
        className={cn(
          "studio-composer relative m-4 mt-0 shrink-0 rounded-[22px] border border-line-strong bg-surface p-3.5 shadow-xs transition-[border-color,box-shadow] focus-within:border-brand/60 focus-within:ring-4 focus-within:ring-brand/10 dark:bg-raised/55",
          dragging && "border-primary/60",
        )}
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(!disabled);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null))
            setDragging(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          attach(Array.from(event.dataTransfer.files));
        }}
        onPaste={(event) => {
          const files = Array.from(event.clipboardData.items)
            .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
            .map((item) => item.getAsFile())
            .filter((file): file is File => !!file);
          if (!files.length) return;
          event.preventDefault();
          attach(files);
        }}
      >
        <AnimatePresence>
          {dragging && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.2, ease: "easeOut" }}
              className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-1.5 rounded-xl bg-background/80 text-sm font-medium backdrop-blur-sm"
            >
              <ImagePlus className="size-6 text-muted-foreground" aria-hidden="true" />
              松开以添加参考图片
            </motion.div>
          )}
        </AnimatePresence>
        {!!images.length && (
          <div className="mb-2 flex flex-wrap gap-2">
            {images.map((file, index) => (
              <motion.div
                key={`${index}-${file.name}-${file.size}-${file.lastModified}`}
                initial={{ opacity: 0, scale: 0.85, filter: "blur(8px)" }}
                animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
                transition={{ type: "spring", duration: 0.4, bounce: 0 }}
                className="flex origin-top-left items-start gap-1"
              >
                <ReferenceImage file={file} />
                <Hint label={`移除参考图片：${file.name}`}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`移除参考图片：${file.name}`}
                    disabled={disabled}
                    onClick={() => setImages(images.filter((_, other) => other !== index))}
                  >
                    <X />
                  </Button>
                </Hint>
              </motion.div>
            ))}
          </div>
        )}
        <Textarea
          data-update-draft={text || images.length || (first && (frames !== FIXED_COMPOSITION.duration_in_frames || keywordEffect || lineCount !== null || bilingual)) ? `聊天 · ${workTitle}（未发送）` : undefined}
          data-update-panel="chat"
          aria-label="字效描述"
          placeholder="描述你想要的字效，或继续提出修改要求…"
          value={text}
          maxLength={8192}
          onChange={(event) => setText(event.target.value)}
          className="min-h-20 resize-none border-0 bg-transparent p-0 text-sm leading-relaxed shadow-none focus-visible:ring-0 dark:bg-transparent"
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              send();
            }
          }}
        />
        {error && (
          <motion.p
            key={error}
            role="alert"
            animate={{ x: [0, 2, -2, 2, -2, 0] }}
            transition={{ duration: 0.3, delay: 0.1 }}
            className="py-2 text-xs text-destructive"
          >
            {error}
          </motion.p>
        )}
        {disabled && disabledReason && (
          <p className="pt-2 text-xs text-muted-foreground">{disabledReason}</p>
        )}
        {/* 首轮生成参数按 2×2 等高（32px）对称网格排列：上行开关、下行下拉，任何栏宽都不折行错位。 */}
        {first && (
          <div className="mt-2.5 grid grid-cols-2 gap-1.5">
            <div
              title="让关键词带自己的字效（如弹跳、发光、描边），之后可在本会话继续修改；未打开时由 Agent 按描述与参考图判断"
              className={cn(
                "flex h-8 w-full items-center justify-between gap-2 rounded-xl border px-3 text-xs transition-colors",
                keywordEffect
                  ? "border-brand/40 bg-brand-soft/45 text-brand-soft-fg"
                  : "border-line bg-raised/70 text-fg-muted hover:border-line-strong hover:text-fg",
              )}
            >
              <label htmlFor={`${switchId}-keyword`} className="cursor-pointer select-none truncate">关键词字效</label>
              <Switch id={`${switchId}-keyword`} checked={keywordEffect} disabled={disabled} onCheckedChange={setKeywordEffect} className="shrink-0 scale-90" />
            </div>
            <div
              title="每组文字带中文与英文；行数按中英文合计，可选两行或四行；未打开时由 Agent 按描述与参考图判断"
              className={cn(
                "flex h-8 w-full items-center justify-between gap-2 rounded-xl border px-3 text-xs transition-colors",
                bilingual
                  ? "border-brand/40 bg-brand-soft/45 text-brand-soft-fg"
                  : "border-line bg-raised/70 text-fg-muted hover:border-line-strong hover:text-fg",
              )}
            >
              <label htmlFor={`${switchId}-bilingual`} className="cursor-pointer select-none truncate">双语字幕</label>
              <Switch id={`${switchId}-bilingual`} checked={bilingual} disabled={disabled} onCheckedChange={changeBilingual} className="shrink-0 scale-90" />
            </div>
            <DurationPicker disabled={disabled} onChange={setFrames} />
            <LineCountPicker value={lineCount} bilingual={bilingual} disabled={disabled} onChange={setLineCount} />
          </div>
        )}
        <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-line/70 pt-2.5">
          <input
            ref={picker}
            disabled={disabled}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            multiple
            className="hidden"
            aria-label="上传参考图片"
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = "";
              attach(files);
            }}
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            className="h-8 rounded-full border border-line bg-raised/70 px-3.5 text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover/60 hover:text-fg"
            onClick={() => picker.current?.click()}
          >
            <ImagePlus className="size-3.5" />
            图片
          </Button>
          {busy && canStop ? (
            <Button type="button" variant="outline" size="sm" className="h-8 rounded-full px-4 text-xs" onClick={onStop}>
              <Square className="size-3.5" />
              停止
            </Button>
          ) : (
            <Button
              type="submit"
              size="sm"
              className="h-8 rounded-full bg-brand px-4 text-xs font-medium text-brand-ink hover:bg-brand-hover"
              disabled={disabled || (!text.trim() && !images.length) || (first && frames === null)}
            >
              发送
              <ArrowUp className="size-3.5" />
            </Button>
          )}
        </div>
      </form>
    </section>
  );
}
