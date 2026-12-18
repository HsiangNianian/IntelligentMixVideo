/** 主页补图与编辑器保存共用独立预览。取帧只读已保存的配置和素材，不接管编辑器的播放时钟。 */
import { useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Tooltip } from "radix-ui";
import { listSprites } from "@/features/sprites/api";
import type { SpriteAsset } from "@/features/sprites/model";
import { defaultAvatarPreview } from "./avatarPreview";
import { readCoverMedia } from "./media";
import { toDraft, type Draft, type PreviewMedia, type Template } from "./model";
import { TemplatePreview, type CaptureCover } from "./TemplatePreview";
import { useTemplatePreviewModel } from "./useTemplatePreviewModel";

/** 固定本次取帧输入，窗口重新聚焦后仍使用同一份草稿与转场选择。 */
interface CoverInput {
  draft: Draft;
  media: PreviewMedia;
  assets: SpriteAsset[];
  transitionRandom?: readonly [number, number];
  stream?: MediaStream;
}

interface FrameProps extends CoverInput {
  resolve: (image: Blob) => void;
  reject: (error: unknown) => void;
}

/** 只挂载预览画布，不读写当前编辑器的草稿、选择或播放进度。 */
function CoverPreview({ draft, media, assets, transitionRandom, stream, resolve, reject }: FrameProps) {
  const capture = useRef<CaptureCover>(null);
  const { previewDraft, preview, spriteClips, coverAssetsReady } = useTemplatePreviewModel(draft, media, assets, transitionRandom);
  const avatar = draft.avatar_preview ?? defaultAvatarPreview;
  useEffect(() => {
    if (!coverAssetsReady || !preview.timeline || !capture.current) {
      reject(new Error(preview.error || "模板预览所需的字效或时间线不可用"));
      return;
    }
    void capture.current(stream).then(resolve, reject);
  }, [coverAssetsReady, preview, stream, resolve, reject]);
  return previewDraft && <TemplatePreview captureRef={capture} draft={previewDraft} media={media} resolved={preview.timeline}
    avatarSource={avatar.source} previewCenter={avatar} sprites={spriteClips} />;
}

/** 以主页已核对的模板详情和原素材取帧；卸载或取消时释放播放器。 */
export async function captureHomeCover(template: Template, signal: AbortSignal, stream?: MediaStream, transitionRandom?: readonly [number, number]): Promise<Blob> {
  const source = template.cover?.source ?? "builtin";
  const media = await readCoverMedia(source, signal);
  const assets = template.clips.length ? await listSprites(signal) : [];
  return capturePreviewCover({ draft: toDraft(template), media, assets, stream, transitionRandom }, signal);
}

// 主页补图和不同模板的保存可能重叠。每次只挂载一个取帧播放器，上传阶段不占用画布。
let lastCapture = Promise.resolve();

/** 编辑器传入保存时的素材和资产目录。上一张失败或取消也要让下一张开始。 */
export function capturePreviewCover(input: CoverInput, signal: AbortSignal): Promise<Blob> {
  const image = lastCapture.then(() => renderCover(input, signal));
  lastCapture = image.then(() => {}, () => {});
  return image;
}

/** 在独立画布取帧，任务结束、失焦或取消时卸载播放器。 */
async function renderCover(input: CoverInput, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted();
  const { stream } = input;
  const host = document.createElement("div");
  host.className = "home-cover-capture";
  // WebKitGTK 和 WebView2 可读取视口外的文档。标签页共享与 WKWebView 取可视区域。
  const offscreen = !stream && /Linux|Windows/.test(navigator.userAgent);
  if (offscreen) {
    host.dataset.offscreen = "";
    host.inert = true; // 键盘切换焦点时跳过后台的播放器和字效 iframe。
  }
  host.setAttribute("aria-hidden", "true");
  document.body.append(host);
  let root: Root | undefined;
  const listeners = new AbortController();
  try {
    return await new Promise<Blob>((resolve, reject) => {
      const options = { signal: listeners.signal };
      // 全屏元素遮住视口取帧画布，离屏快照仍可继续。恢复时沿用原输入，忽略旧播放器的迟到回执。
      const sync = () => {
        if ((!offscreen && document.fullscreenElement) || (!stream && (document.hidden || !document.hasFocus()))) {
          root?.unmount();
          root = undefined;
        } else if (!root) {
          const current = root = createRoot(host);
          current.render(<Tooltip.Provider><CoverPreview {...input}
            resolve={image => { if (root === current) resolve(image); }}
            reject={error => { if (root === current) reject(error); }} /></Tooltip.Provider>);
        }
      };
      if (!offscreen) document.addEventListener("fullscreenchange", sync, options);
      if (!stream) {
        window.addEventListener("focus", sync, options);
        window.addEventListener("blur", sync, options);
        document.addEventListener("visibilitychange", sync, options);
      }
      signal.addEventListener("abort", () => reject(signal.reason), options);
      sync();
    });
  } finally {
    listeners.abort();
    root?.unmount();
    host.remove();
  }
}
