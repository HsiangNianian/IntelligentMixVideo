/** 模板存储边界：保存请求使用 Protobuf，读取 JSON 响应并兼容旧服务端的二进制响应。 */
import { updateFetch as fetch } from "@/lib/update-guard";
import { diagnosticTask } from "@/lib/diagnostics";
import { create, fromBinary, fromJson, toBinary, toJson, type DescMessage } from "@bufbuild/protobuf";
import { timestampDate } from "@bufbuild/protobuf/wkt";
import { apiBase } from "@/lib/api-base";
import {
  EffectTemplateEditorSchema,
  GetTemplateResponseSchema,
  ListTemplatesResponseSchema,
  SaveTemplateRequestSchema,
  SaveTemplateResponseSchema,
  SplitScreenSchema,
  AvatarEffectsSchema,
  FrameMaskSchema,
  type TemplateRecord,
} from "@/generated/imv/template/v1/template_pb";
import { defaultEditor, draftEffects, type Category, type Draft, type Editor, type EffectTrack, type RemotionClip, type Template, type TemplateSummary } from "./model";
import { validateTemplateTracks } from "./tracks";
import { BOUND_TEXT_PARAMETERS, validateClipSlots } from "./clips";
import { validateFrameMask, type FrameMask, type FrameMaskCrop } from "./frameMask";
import { defaultCircleAvatar, defaultSplitScreen, validateSplitScreen, type SplitScreen } from "./splitScreen";
import { defaultAvatarEffects, validateAvatarEffects, type AvatarEffects } from "./avatarEffects";
import { defaultAvatarPreview, validateAvatarPreview } from "./avatarPreview";

/** 还原现有模板视图的字段名称、可空时长及 UTC 时间；`remotion` 轨道拆成独立的片段列表，不进入 IMS 对象。 */
function toTemplate(record: TemplateRecord): Template {
  if (!record.tracks || !record.createdAt || !record.updatedAt)
    throw new Error("模板响应缺少必要字段");
  const wireTracks = record.tracks.tracks;
  if (record.transitionMode !== undefined && !["sequence", "random"].includes(record.transitionMode))
    throw new Error("转场设置方式无效");
  return {
    ...(record.cover ? { cover: record.cover } : {}),
    name: record.name,
    description: record.description,
    effect_ids: record.effectIds,
    transition_duration_seconds: record.transitionDurationSeconds,
    transition_mode: record.transitionMode as Draft["transition_mode"],
    transition_enabled: record.transitionEnabled ?? true,
    ...(record.avatarPreview ? { avatar_preview: validateAvatarPreview({ x: record.avatarPreview.x ?? defaultAvatarPreview.x, y: record.avatarPreview.y ?? defaultAvatarPreview.y, source: record.avatarPreview.source ?? defaultAvatarPreview.source }) } : {}),
    ...(record.frameMask ? { frame_mask: validateFrameMask(toJson(FrameMaskSchema, record.frameMask) as unknown as FrameMask) } : {}),
    ...(record.avatarEffects ? { avatar_effects: (() => {
      const value = { ...defaultAvatarEffects(), ...toJson(AvatarEffectsSchema, record.avatarEffects) as Partial<AvatarEffects> };
      validateAvatarEffects(value);
      return value;
    })() } : {}),
    ...(record.splitScreen ? { split_screen: (() => {
      const raw = toJson(SplitScreenSchema, record.splitScreen) as Partial<SplitScreen>;
      const defaults = defaultSplitScreen();
      const layout = { ...defaults, ...raw, material: { ...defaults.material, ...raw.material }, avatar: { ...defaults.avatar, ...raw.avatar },
        ...(raw.circleAvatar ? { circleAvatar: { ...defaultCircleAvatar, ...raw.circleAvatar } } : {}),
        subtitle: { ...defaults.subtitle, ...raw.subtitle }, subtitleEn: { ...defaults.subtitleEn, ...raw.subtitleEn } };
      validateSplitScreen(layout);
      return layout;
    })() } : {}),
    template_id: record.templateId,
    created_at: timestampDate(record.createdAt).toISOString(),
    updated_at: timestampDate(record.updatedAt).toISOString(),
    effects: record.effects.map((effect) => ({
      id: effect.id,
      category: effect.category as Category,
      name: effect.name,
      effect_id: effect.effectId,
      parameters: effect.parameters,
      preview_url: effect.previewUrl,
    })),
    tracks: wireTracks.filter((track) => track.target !== "remotion").map((track): EffectTrack => {
      if ((track.target !== "transition" && track.start === undefined) || !track.editor)
        throw new Error("模板对象缺少必要字段");
      const received = toJson(EffectTemplateEditorSchema, track.editor) as Partial<Editor>;
      if (Object.keys(defaultEditor).some((key) => !key.startsWith("subtitleKeyword") && !key.startsWith("titleKeyword") && key !== "titleFont" && key !== "subtitleFont" && !Object.prototype.hasOwnProperty.call(received, key)))
        throw new Error("模板编辑配置缺少必要字段");
      const editor = { ...defaultEditor, ...received };
      return {
        id: track.id,
        target: track.target as EffectTrack["target"],
        ...(track.language !== undefined ? { language: track.language as EffectTrack["language"] } : {}),
        ...(track.enabled !== undefined ? { enabled: track.enabled } : {}),
        ...(track.startMode ? { start_mode: track.startMode as EffectTrack["start_mode"] } : {}),
        ...(track.start !== undefined ? { start: track.start } : {}),
        duration: track.duration ?? null,
        ...(track.transitionBoundary !== undefined ? { transition_boundary: track.transitionBoundary } : {}),
        editor,
      };
    }),
    clips: wireTracks.filter((track) => track.target === "remotion").map((track): RemotionClip => {
      if (track.start === undefined || !track.spriteId)
        throw new Error("模板对象缺少必要字段");
      const remotion = track.editor?.remotion;
      const parameters: RemotionClip["parameters"] = {};
      for (const item of remotion?.parameters ?? []) {
        const value = item.stringListValue ? [...item.stringListValue.values] : item.stringValue ?? item.numberValue ?? item.boolValue;
        if (value !== undefined) parameters[item.key] = value;
      }
      const transform: RemotionClip["transform"] = {};
      for (const name of ["x", "y", "scale", "rotation", "opacity"] as const) {
        const value = remotion?.transform?.[name];
        if (value !== undefined) transform[name] = value;
      }
      const purpose = remotion?.businessTarget;
      if (purpose && !["title", "subtitle", "decoration"].includes(purpose)) throw new Error("Remotion 片段用途无效");
      // 旧用途保持独立叠加，不能在读取时隐式迁移为替代 IMS 文字的槽位。
      const textTarget = track.textTarget;
      // 两种文字绑定都由总线填入正文，清除旧覆盖但保留样式。
      if (purpose && (textTarget === "title" || textTarget === "subtitle" || purpose === "title" || purpose === "subtitle"))
        for (const key of BOUND_TEXT_PARAMETERS) delete parameters[key];
      return {
        id: track.id, sprite_id: track.spriteId, start: track.start, duration: track.duration ?? null, parameters, transform,
        ...(remotion?.fixedText !== undefined ? {
          fixed_text: remotion.fixedText, fixed_text_en: remotion.fixedTextEn,
          start_mode: track.startMode === "percent" ? "percent" : "seconds",
        } : {}),
        ...(purpose ? { business_target: purpose as RemotionClip["business_target"] } : {}),
        ...(textTarget === "title" || textTarget === "subtitle" ? { text_target: textTarget } : {}),
        ...(track.language !== undefined ? { language: track.language as RemotionClip["language"] } : {}),
        ...(track.transitionBoundary !== undefined ? { transition_boundary: track.transitionBoundary } : {}),
      };
    }),
  };
}

/** 有界云端请求；读取可取消，写入失败由用户确认后重试。 */
async function cloud<T>(
  call: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
  timeoutMessage = "请求超时，草稿已保留。保存结果可能已写入，请刷新列表确认后再重试。",
  networkMessage = "无法连接服务端，请确认 API 已启动后重试。",
): Promise<T> {
  return diagnosticTask("前端模板", "模板读写", async (trace) => {
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 20_000);
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) controller.abort();
    try {
      return await trace.run(() => call(controller.signal));
    } catch (error) {
      if (signal?.aborted) throw error;
      if (timedOut)
        throw new Error(timeoutMessage);
      if (error instanceof TypeError)
        throw new Error(networkMessage);
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  });
}

/** ZOS 确认已发布的 PNG 缺失时，主页可按原素材重新发布。 */
class MissingCoverObject extends Error {}

/** 封面 PUT 的目标修订已经过期，主页可按模板 ID 核对最新发布。 */
export class CoverRevisionConflict extends Error {}

/** 旧上传地址会忽略选区并发布图片，所有新上传都必须走独立的裁剪地址。 */
const MASK_CROP_PATH = "/template/frame-mask-images/crop";

/** 在现有模板路由发送请求，并将 HTTP 错误转换为编辑器可显示的消息。 */
async function cloudRequest(path: string, method: "GET" | "POST" | "DELETE" | "PUT", signal: AbortSignal, body?: Uint8Array | FormData, address = apiBase()): Promise<Response> {
  const response = await fetch(`${address}${path}`, {
    method,
    headers: {
      Accept: "application/json",
      ...(body instanceof Uint8Array ? { "Content-Type": "application/x-protobuf" } : {}),
    },
    body: body instanceof Uint8Array ? Uint8Array.from(body) : body,
    signal,
  });
  if (!response.ok) {
    if (path === MASK_CROP_PATH && (response.status === 404 || response.status === 405))
      throw new Error("服务端不支持蒙版裁剪，请升级服务端后重试。");
    const { detail } = await response.json().catch(() => ({})) as { detail?: unknown };
    if (response.status === 404 && detail && typeof detail === "object" && "code" in detail && detail.code === "cover_object_missing")
      throw new MissingCoverObject("封面图片已丢失");
    const message = typeof detail === "string" ? detail : Array.isArray(detail)
      ? detail.map((error: { loc?: unknown[]; msg?: string }) => `${error.loc?.slice(1).join(".")}：${error.msg}`).join("；")
      : `HTTP ${response.status}`;
    if (method === "PUT" && response.status === 409) throw new CoverRevisionConflict(message);
    throw new Error(message);
  }
  return response;
}

/** 按响应类型兼容旧服务端；新增 JSON 字段不阻断旧客户端读取已知字段。 */
async function readTemplateResponse<T extends DescMessage>(schema: T, response: Response) {
  const mediaType = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
  return mediaType === "application/x-protobuf"
    ? fromBinary(schema, new Uint8Array(await response.arrayBuffer()))
    : fromJson(schema, await response.json(), { ignoreUnknownFields: true });
}

/** 获取共享模板列表；组件卸载时取消请求。 */
export function listTemplates(signal?: AbortSignal): Promise<TemplateSummary[]> {
  return cloud(
    async (requestSignal) => {
      const response = await cloudRequest("/template", "GET", requestSignal);
      return (await readTemplateResponse(ListTemplatesResponseSchema, response))
        .templates.map((record) => {
          if (!record.createdAt || !record.updatedAt) throw new Error("模板摘要缺少时间");
          return { ...(record.cover ? { cover: record.cover } : {}), template_id: record.templateId, name: record.name, description: record.description,
            created_at: timestampDate(record.createdAt).toISOString(), updated_at: timestampDate(record.updatedAt).toISOString(),
            title: record.title, subtitle: record.subtitle, track_count: record.trackCount, validation_error: record.validationError };
        });
    },
    signal,
  );
}

/** 切换时读取最新详情，避免列表缓存覆盖其他客户端的更新。 */
export function getTemplate(id: string, signal?: AbortSignal): Promise<Template> {
  return cloud(async (requestSignal) => {
    const response = await cloudRequest(`/template/${encodeURIComponent(id)}`, "GET", requestSignal);
    const message = await readTemplateResponse(GetTemplateResponseSchema, response);
    if (!message.template) throw new Error("模板响应缺少内容");
    return toTemplate(message.template);
  }, signal);
}

/** 固定正文即使等于资产默认值也要随摆放保存，覆盖发布资产不能更改气泡文案。 */
function clipEditor(clip: RemotionClip) {
  const parameters = Object.entries(clip.parameters).map(([key, value]) => ({
    key,
    ...(Array.isArray(value) ? { stringListValue: { values: value } }
      : typeof value === "string" ? { stringValue: value }
        : typeof value === "number" ? { numberValue: value }
          : { boolValue: value }),
  }));
  const transform = Object.keys(clip.transform).length ? clip.transform : undefined;
  const businessTarget = clip.business_target ? clip.text_target ?? clip.business_target : undefined;
  return parameters.length || transform || businessTarget || clip.fixed_text !== undefined ? {
    remotion: { parameters, transform, businessTarget, fixedText: clip.fixed_text, fixedTextEn: clip.fixed_text_en },
  } : {};
}

/**
 * 统一创建、更新及另存为；只有调用方明确传 ID 时才覆盖已有模板。
 * 保存要求标题和底部字幕各一个，基础文字允许不选择效果。
 * 片段在线路上是 `remotion` 轨道，排在 IMS 对象之后，与模板在同一次请求里原子保存。
 */
export async function saveTemplate(draft: Draft, id?: string, baselineHadMask = false, coverSource?: string): Promise<Template> {
  if (!draft.name.trim()) return Promise.reject(new Error("请输入模板名称"));
  validateTemplateTracks(draft.tracks);
  validateClipSlots(draft);
  if (draft.frame_mask) validateFrameMask(draft.frame_mask);
  if (draft.split_screen) validateSplitScreen(draft.split_screen);
  if (draft.avatar_effects) validateAvatarEffects(draft.avatar_effects);
  if (draft.avatar_preview) validateAvatarPreview(draft.avatar_preview);
  for (const target of ["title", "subtitle"])
    if (draft.tracks.filter((track) => track.target === target && track.language !== "en").length !== 1)
      throw new Error("保存模板需要标题和底部字幕各一个");
  const effect_ids = draftEffects(draft);
  const message = create(SaveTemplateRequestSchema, {
    name: draft.name.trim(),
    description: draft.description.trim(),
    effectIds: effect_ids,
    transitionDurationSeconds: draft.transition_duration_seconds,
    transitionMode: draft.transition_mode ?? "sequence",
    transitionEnabled: draft.transition_enabled ?? true,
    // 只有保存基线带蒙版、当前草稿已移除时才发送空消息；普通无蒙版保存仍兼容旧服务端。
    frameMask: draft.frame_mask ? {
      top: { ...draft.frame_mask.top, imageId: draft.frame_mask.top.imageId ?? "" },
      bottom: { ...draft.frame_mask.bottom, imageId: draft.frame_mask.bottom.imageId ?? "" },
    } : (baselineHadMask ? {} : undefined),
    splitScreen: draft.split_screen,
    avatarEffects: draft.avatar_effects,
    avatarPreview: draft.avatar_preview,
    tracks: {
      tracks: [
        ...draft.tracks.map((track) => ({
          id: track.id,
          target: track.target,
          language: track.language,
          enabled: track.enabled,
          startMode: track.start_mode,
          start: track.start,
          duration: track.duration ?? undefined,
          transitionBoundary: track.transition_boundary,
          editor: track.editor,
        })),
        // 片段只写这次摆放的配置；没有修改时 editor 必须是空消息而不是缺省。
        ...draft.clips.map((clip) => ({
          id: clip.id,
          target: "remotion",
          startMode: clip.start_mode ?? "seconds",
          start: clip.start,
          duration: clip.duration ?? undefined,
          editor: clipEditor(clip),
          spriteId: clip.sprite_id,
          textTarget: clip.text_target,
          language: clip.language,
          transitionBoundary: clip.transition_boundary,
        })),
      ],
    },
    templateId: id,
    coverSource,
  });
  const payload = toBinary(SaveTemplateRequestSchema, message);
  return cloud(async (requestSignal) => {
    const response = await cloudRequest("/template", "POST", requestSignal, payload);
    const saved = await readTemplateResponse(SaveTemplateResponseSchema, response);
    if (!saved.template) throw new Error("模板响应缺少内容");
    return toTemplate(saved.template);
  });
}

/** 删除单个模板；成功后由调用方更新列表。 */
export function deleteTemplate(id: string): Promise<void> {
  const address = apiBase();
  return cloud(async (requestSignal) => {
    await cloudRequest(`/template/${encodeURIComponent(id)}`, "DELETE", requestSignal, undefined, address);
    coverBlobs.delete(address + "/" + id);
    publishedCovers.delete(address + "/" + id);
  });
}

/** 原图与选区一起提交，整图也显式给出边界；服务端确认选区后才替换草稿。 */
export function uploadFrameMaskImage(file: File, crop: FrameMaskCrop, signal: AbortSignal): Promise<string> {
  return cloud(async (requestSignal) => {
    const body = new FormData();
    body.append("file", file);
    body.append("crop", JSON.stringify(crop));
    const response = await cloudRequest(MASK_CROP_PATH, "POST", requestSignal, body);
    const result = await response.json() as { imageId?: unknown; cropped?: unknown };
    if (typeof result.imageId !== "string" || !/^[a-f0-9]{64}$/.test(result.imageId)) throw new Error("图片上传响应无效");
    if (result.cropped !== true) throw new Error("服务端未确认裁剪区域，请升级服务端后重试。");
    return result.imageId;
  }, signal, "图片上传超时，原效果已保留，请重试。");
}

/** 固定参数隔离旧版不带 Origin 的一年缓存，同一图片仍可在缩略图和预览之间复用。 */
function frameMaskImagePath(imageId: string): string {
  return `/template/frame-mask-images/${encodeURIComponent(imageId)}?cors=1`;
}

/** 缩略图每次使用当前服务地址，草稿只保存图片 ID。 */
export function frameMaskImageUrl(imageId: string): string {
  return apiBase() + frameMaskImagePath(imageId);
}

/** 有界、可取消地读取图片；blob 由预览组件负责解码及释放。 */
export function readFrameMaskImage(imageId: string, signal: AbortSignal): Promise<Blob> {
  return cloud(
    async (requestSignal) => (await cloudRequest(frameMaskImagePath(imageId), "GET", requestSignal)).blob(),
    signal, "请求超时，请重试。", "请检查网络或跨域访问设置。",
  );
}

/** 主页网格、删除确认和操练场共享进行中的读取及已发布的 PNG，内存最多保留 30 项。 */
const publishedCovers = new Map<string, { revision: string; image: Promise<Blob> }>();

/** 按已发布版本复用，在固定 URL 读取新版。单张卡片卸载不会中止其他视图仍在等待的请求。 */
export function readTemplateCover(id: string, revision: string): Promise<Blob> {
  const key = apiBase() + "/" + id;
  const cached = publishedCovers.get(key);
  if (cached?.revision === revision) {
    publishedCovers.delete(key);
    publishedCovers.set(key, cached);
    return cached.image;
  }
  const image = cloud(async (signal) => (await cloudRequest(`/template/${encodeURIComponent(id)}/cover`, "GET", signal)).blob())
    .catch((error) => {
      if (publishedCovers.get(key)?.image === image) publishedCovers.delete(key);
      throw error;
    });
  publishedCovers.set(key, { revision, image });
  if (publishedCovers.size > 30) publishedCovers.delete(publishedCovers.keys().next().value!);
  return image;
}

/** 只保留仍挂载且上次下载失败的卡片；手动同步时与最新列表核对后重试。 */
const failedCoverReads = new Set<(items: TemplateSummary[], missing: Set<string>) => Promise<void> | undefined>();

/** 将共享下载结果交给卡片；卸载或更换版本即取消该卡片的回调和重试。 */
export function watchTemplateCover(id: string, revision: string, show: (image: Blob | null) => void) {
  const address = apiBase();
  let active = true;
  // 版本变化由卡片按新版本加载；只在同一服务、同一发布版本下重试原请求。
  const retry = (items: TemplateSummary[], missing: Set<string>) => address === apiBase() && items.some(item =>
    item.template_id === id && item.cover?.url && item.cover.publishedRevision === revision) ? load(missing) : undefined;
  /** 同一张封面在多个陈列区失败时，readTemplateCover 会合并它们的请求。 */
  function load(missing?: Set<string>) {
    return readTemplateCover(id, revision).then(image => {
      if (active) { failedCoverReads.delete(retry); show(image); }
    }, error => {
      if (error instanceof MissingCoverObject) missing?.add(id);
      if (active) { failedCoverReads.add(retry); show(null); }
    });
  }
  void load();
  return () => { active = false; failedCoverReads.delete(retry); };
}

/** 手动同步等待当前封面下载及失败卡片的重读；只将存储确认缺失的对象交给补图流程。 */
export async function syncLoadedCovers(items: TemplateSummary[]) {
  const missing = new Set<string>();
  const reads = items.flatMap(item => {
    const cached = publishedCovers.get(apiBase() + "/" + item.template_id);
    if (!cached || !item.cover?.url) return [];
    const image = cached.revision === item.cover.publishedRevision ? cached.image : readTemplateCover(item.template_id, item.cover.publishedRevision);
    return [image.catch(error => { if (error instanceof MissingCoverObject) missing.add(item.template_id); })];
  });
  await Promise.all([...reads, ...Array.from(failedCoverReads, retry => retry(items, missing))]);
  return missing;
}

/** 取帧前按服务和模板登记任务，只有仍持有该条目的任务可写入待重传 PNG。 */
const coverBlobs = new Map<string, { revision: string; blob?: Blob; refresh: boolean }>();

/** 优先重传同版本截图。目标修订过期后丢弃其截图，临时故障继续保留供重试。 */
export async function publishCover(id: string, revision: string, capture: (() => Promise<Blob>) | undefined, refresh = false, signal?: AbortSignal) {
  return diagnosticTask("前端模板", `更新封面 ${id}`, async (trace) => {
    const address = apiBase();
    const key = address + "/" + id;
    signal?.throwIfAborted();
    let item = coverBlobs.get(key);
    if (item?.revision !== revision || !item.blob) {
      if (!capture) throw new Error("待重传的封面已变化，请刷新重试");
      item = { revision, refresh };
      coverBlobs.set(key, item);
      try {
        trace.step("开始截取预览画面");
        const captured = await trace.run(capture);
        trace.step("预览截图已取得");
        signal?.throwIfAborted();
        if (coverBlobs.get(key) !== item) throw new CoverRevisionConflict("封面任务已更新");
        if (address !== apiBase()) throw new Error("服务地址已切换，请在原服务重试");
        item.blob = captured;
      } catch (error) {
        if (coverBlobs.get(key) === item) coverBlobs.delete(key);
        throw error;
      }
    }
    if (refresh) item.refresh = true;
    const body = new FormData();
    body.set("file", item.blob, "cover.png");
    if (item.refresh) body.set("refresh", "true");
    trace.step("上传封面到当前模板修订");
    const result = await trace.run(() => cloud(async signal => {
      const response = await cloudRequest(`/template/${id}/cover/${revision}`, "PUT", signal, body, address);
      return await response.json() as { url: string; revision: string; source?: string };
    }, signal, "封面上传超时，请重试。")).catch(error => {
      if (error instanceof CoverRevisionConflict && coverBlobs.get(key) === item) coverBlobs.delete(key);
      throw error;
    });
    if (item.refresh && result.revision === revision) throw new Error("请更新本地服务后再刷新封面");
    if (coverBlobs.get(key) === item) coverBlobs.delete(key);
    return result;
  });
}

/** 可在主页直接重传的内存图片；其余重试须回到对应模板的预览。 */
export function hasCoverBlob(id: string, revision: string) {
  const item = coverBlobs.get(apiBase() + "/" + id);
  return item?.revision === revision && !!item.blob;
}
