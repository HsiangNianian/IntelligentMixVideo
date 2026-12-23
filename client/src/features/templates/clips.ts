/**
 * 模板里 Remotion 片段的编辑操作：纯函数，返回新草稿且不修改输入。
 * 片段与 IMS 对象共用名额：字效绑定标题或字幕，也能独立作为气泡字；转场占用视频交界处，视频特效占用唯一的 VFX。
 */
import type { ParameterValue } from "@/components/ParameterControl";
import { SpriteKind } from "@/generated/imv/sprite/v1/sprite_pb";
import type { SpriteAsset } from "@/features/sprites/model";
import { BILINGUAL_PROP, contentLines, type ClipTransform, type TransformField } from "@/features/sprites/parameters";
import { boundText, defaultEditor, singleRowText, textKey, textRoles, type Draft, type RemotionClip, type TextRole, type TextLanguage } from "./model";
import { fixedTextTrack, setBilingual, validateTrack, type ResolvedTimeline } from "./tracks";
import { compactTransitions, nextTransitionBoundary } from "./transitions";

/** 片段与 IMS 对象共用的轨道上限，与服务端和本地文件一致。 */
const maxTracks = 100;

/** 片段在模板里占用的对象，与 IMS 对象的时间轴行一致。 */
export type ClipSlot = TextRole | "transition" | "vfx" | "filter";

/** 字效作用于文字时，这些参数由该文字对象提供（合成时由总线填入），摆放不再单独覆盖；双语字效的英文同样来自它的英文对象。 */
export const BOUND_TEXT_PARAMETERS = ["text", "keywords", BILINGUAL_PROP];

/** 画布描述，用于提示：宽×高 @ 帧率。 */
function canvasLabel(asset: SpriteAsset): string {
  return `${asset.width}×${asset.height} @ ${asset.fps} FPS`;
}

/** 片段占用的对象：已保存的绑定优先，否则按资产分类；字效尚未选择文字对象或目录未读到资产时返回 undefined。 */
export function clipSlot(clip: RemotionClip, asset?: SpriteAsset): ClipSlot | undefined {
  if (clip.fixed_text !== undefined) return "bubble";
  if (clip.text_target) return clip.text_target;
  if (clip.transition_boundary !== undefined) return "transition";
  if (!asset || asset.kind === SpriteKind.TEXT) return undefined;
  return asset.kind === SpriteKind.FILTER_OVERLAY ? "filter" : asset.kind === SpriteKind.TRANSITION_OVERLAY ? "transition" : "vfx";
}

/** 交界处是否已被 IMS 转场或其他 Remotion 转场占用。 */
export function boundaryTaken(draft: Draft, boundary: number, except?: string): boolean {
  return draft.tracks.some((track) => track.target === "transition" && track.transition_boundary === boundary)
    || draft.clips.some((clip) => clip.id !== except && clip.transition_boundary === boundary);
}

/** VFX 名额是否已被 IMS 画面特效或 Remotion 视频特效占用；`known` 用于查找片段的资产分类。 */
export function vfxTaken(draft: Draft, known: SpriteAsset[], except?: string): boolean {
  return draft.tracks.some((track) => track.target === "vfx")
    || draft.clips.some((clip) => clip.id !== except && clipSlot(clip, known.find((item) => item.id === clip.sprite_id)) === "vfx");
}

/** 已作用于该文字对象的 Remotion 字效。 */
function textClip(draft: Draft, role: TextRole, except?: string, language?: TextLanguage): RemotionClip | undefined {
  return draft.clips.find((clip) => clip.id !== except && clip.text_target === role && textKey(role, clip.language) === textKey(role, language));
}

/** 添加与改绑共用的文字检查：双语字效占用中英两种语言，并自动创建或恢复对应英文对象；`replace` 允许直接覆盖同一文字槽位的已有字效。 */
function prepareTextBinding(
  draft: Draft,
  asset: SpriteAsset | undefined,
  known: SpriteAsset[],
  role: "title" | "subtitle",
  language?: TextLanguage,
  except?: string,
  replace = false,
): Draft {
  if (asset?.bilingual && language === "en") throw new Error(`「${asset.name}」是双语字效，已同时显示中英两种语言，请作用于中文${role === "title" ? "标题" : "字幕"}`);
  const existing = textClip(draft, role, except, language);
  if (existing) {
    if (!replace) throw new Error(`${textRoles[role]}已有 Remotion 字效，请先移除再添加`);
    draft = { ...draft, clips: draft.clips.filter((clip) => clip.id !== existing.id) };
  }
  const chinese = textClip(draft, role, except);
  if ((asset?.bilingual && textClip(draft, role, except, "en"))
    || (language === "en" && known.some((item) => item.id === chinese?.sprite_id && item.bilingual)))
    throw new Error("双语字效已显示英文，不能同时绑定独立英文字效，请先移除已有字效");
  return asset?.bilingual ? setBilingual(draft, role, true) : draft;
}

/** 复制这次的文字和样式，解除标题、字幕或旧用途绑定，保持摆放 ID 和层级。 */
export function asBubble(clip: RemotionClip, asset: SpriteAsset, tracks: Draft["tracks"]): RemotionClip {
  const source = boundText(tracks, clip);
  const role = clip.text_target;
  const english = asset.bilingual && role ? tracks.find((track) => track.target === role && track.language === "en") : undefined;
  // 旧摆放可直接覆盖正文。多出的行合入末行，避免保留无法在气泡面板编辑的文字。
  function copy(key: string, sample: string | undefined, fallback: string) {
    const value = sample ?? clip.parameters[key] ?? asset.parameters.find((item) => item.field.key === key)?.defaultValue;
    const text = typeof value === "string" ? value : fallback;
    const rows = contentLines(asset);
    // 英文单独绑定时固定只用上栏，与原字幕和标题的叠加预览一致。
    if (source?.language === "en" || (key === BILINGUAL_PROP && rows === 1)) return singleRowText(text);
    const parts = text.split("\n");
    return parts.length <= rows ? text : [...parts.slice(0, rows - 1), parts.slice(rows - 1).join(" ")].join("\n");
  }
  return {
    id: clip.id, sprite_id: clip.sprite_id, transform: clip.transform,
    parameters: Object.fromEntries(Object.entries(clip.parameters).filter(([key]) => !BOUND_TEXT_PARAMETERS.includes(key))),
    fixed_text: copy("text", role && source?.editor[role], defaultEditor.bubbleText),
    ...(asset.bilingual ? { fixed_text_en: copy(BILINGUAL_PROP, role && english?.editor[role], "") } : {}),
    start_mode: source?.start_mode ?? "seconds", start: source?.start ?? clip.start,
    duration: source?.duration ?? (source ? asset.seconds || null : clip.duration),
  };
}

/**
 * 添加一次摆放并按分类占用模板对象：字效作用于 `role`（当前选择的文字对象）时直接覆盖同位置已有 Remotion 字效，
 * 转场追加到统一列表，视频特效占用 VFX 名额；占用文字或交界处的片段起点与时长由 `timeClips` 按所占对象计算。
 * 叠加渲染要求所有片段的画布尺寸与帧率相同，所以与保留片段画布不同的资产也在这里拒绝；`known` 是用来查找已添加片段资产的目录，服务端保存时仍会复核。
 */
export function addClip(draft: Draft, asset: SpriteAsset, known: SpriteAsset[], role: TextRole = "title", language?: TextLanguage, bubbleStart = 0): Draft {
  const clash = draft.clips
    .map((existing) => known.find((item) => item.id === existing.sprite_id))
    .find((item) => item && (item.width !== asset.width || item.height !== asset.height || item.fps !== asset.fps));
  if (clash) throw new Error(`「${asset.name}」的画布（${canvasLabel(asset)}）与已添加的「${clash.name}」（${canvasLabel(clash)}）不一致，叠加视频要求同一模板里的资产画布尺寸和帧率相同`);
  let clip: RemotionClip = {
    id: `sprite-${crypto.randomUUID()}`,
    sprite_id: asset.id,
    start: 0,
    duration: asset.seconds > 0 ? asset.seconds : null,
    parameters: {},
    transform: {},
  };
  if (asset.kind === SpriteKind.TEXT) {
    if (role === "bubble") {
      clip = asBubble({ ...clip, start: bubbleStart }, asset, draft.tracks);
    } else {
      draft = prepareTextBinding(draft, asset, known, role, language, undefined, true);
      clip.text_target = role;
      if (language) clip.language = language;
    }
  } else if (asset.kind === SpriteKind.TRANSITION_OVERLAY) {
    clip.transition_boundary = nextTransitionBoundary(draft);
  } else if (asset.kind !== SpriteKind.FILTER_OVERLAY && vfxTaken(draft, known)) {
    throw new Error("画面特效最多一个，Remotion 视频特效也占用这个名额，请先移除已有的画面特效");
  }
  // 替换后的剩余片段与自动新增的英文对象均计入上限；失败时纯函数不会改变调用方的草稿。
  if (draft.tracks.length + draft.clips.length >= maxTracks) throw new Error("轨道数量不能超过 100");
  return { ...draft, clips: [...draft.clips, clip] };
}

/** 改变作用对象并检查占用；双语字效自动启用新对象的英文，清除由文字对象提供的正文与关键词覆盖。 */
export function bindClip(draft: Draft, id: string, binding: { text_target: "title" | "subtitle"; language?: TextLanguage } | { transition_boundary: number }, known: SpriteAsset[] = []): Draft {
  if ("text_target" in binding) {
    const clip = draft.clips.find((item) => item.id === id);
    draft = prepareTextBinding(draft, known.find((item) => item.id === clip?.sprite_id), known, binding.text_target, binding.language, id);
  }
  if ("transition_boundary" in binding && boundaryTaken(draft, binding.transition_boundary, id))
    throw new Error(`交界处 ${binding.transition_boundary} 已有转场，请先移除`);
  return { ...draft, clips: draft.clips.map((clip) => {
    if (clip.id !== id) return clip;
    if (!("text_target" in binding)) return { ...clip, ...binding };
    const parameters = Object.fromEntries(Object.entries(clip.parameters).filter(([key]) => !BOUND_TEXT_PARAMETERS.includes(key)));
    return { ...clip, ...binding, language: binding.language, parameters };
  }) };
}

/** 保存前检查片段占用的对象互不冲突；分类是否相符与 VFX 名额需要资产分类，由服务端复核。 */
export function validateClipSlots(draft: Draft): void {
  const texts = new Set<string>();
  for (const clip of draft.clips) {
    if (clip.fixed_text !== undefined) {
      if (clip.text_target || clip.business_target || clip.transition_boundary !== undefined)
        throw new Error("AI 气泡字不能同时绑定其他对象");
      if (!clip.fixed_text.trim() || clip.fixed_text_en?.trim() === "") throw new Error("AI 气泡字的固定文字不能为空");
      validateTrack(fixedTextTrack(clip));
    }
    if (clip.text_target && clip.transition_boundary !== undefined) throw new Error("Remotion 片段不能同时作用于文字和视频交界处");
    if (clip.text_target) {
      const key = textKey(clip.text_target, clip.language);
      if (texts.has(key)) throw new Error("每个标题或字幕最多一个 Remotion 字效");
      texts.add(key);
      if (clip.language === "en" && !boundText(draft.tracks, clip)) throw new Error("英文字幕或标题对象不存在");
    }
    if (clip.transition_boundary !== undefined && boundaryTaken(draft, clip.transition_boundary, clip.id)) throw new Error("每个视频交界处最多一个转场");
  }
}

/** 预览中没有有效时间的字效与转场隐藏，列表标为未应用。 */
export function hiddenTextClips(draft: Draft, resolved: ResolvedTimeline): Set<string> {
  return new Set(draft.clips.filter((clip) => {
    if (clip.fixed_text !== undefined) {
      const shown = resolved.tracks[clip.id];
      return !shown || shown.end <= shown.start;
    }
    if (clip.transition_boundary !== undefined) {
      const transition = resolved.transitions[clip.transition_boundary - 1];
      return !transition || transition.end <= transition.start;
    }
    const text = boundText(draft.tracks, clip);
    const shown = text ? resolved.tracks[text.id] : undefined;
    return !!text && (text.enabled === false || !(shown && shown.end > shown.start));
  }).map((clip) => clip.id));
}

/**
 * 把本次预览算出的秒数写入占用对象的片段，供右侧列表、时间轴、叠加预览和保存数据使用：字效采用所作用文字的显示区间，
 * Remotion 转场预览采用计算后的区间，保存保留原有时长；所作用文字不显示时保留原值（见 `hiddenTextClips`）。合成时按实际素材重新计算；没有变化的片段与列表保持原引用。
 */
export function timeClips(draft: Draft, resolved: ResolvedTimeline, purpose: "preview" | "save" = "preview"): Draft {
  const round = (seconds: number) => Math.round(seconds * 1000) / 1000;
  const clips = draft.clips.map((clip) => {
    // 百分比、到片尾及超出预览的原始规则必须保留，只有本次预览才换算成秒。
    if (clip.fixed_text !== undefined) {
      const shown = resolved.tracks[clip.id];
      if (purpose === "save" || !shown || shown.end <= shown.start) return clip;
      const duration = shown.end - shown.start;
      if (clip.start_mode !== "percent" && shown.start === clip.start && duration === clip.duration) return clip;
      return { ...clip, start_mode: "seconds" as const, start: shown.start, duration };
    }
    let timing: Pick<RemotionClip, "start" | "duration"> | undefined;
    const text = boundText(draft.tracks, clip);
    const shown = text ? resolved.tracks[text.id] : undefined;
    if (shown && shown.end > shown.start) timing = { start: round(shown.start), duration: round(shown.end - shown.start) };
    else if (purpose === "preview" && clip.transition_boundary !== undefined && resolved.transitions[clip.transition_boundary - 1]) {
      const transition = resolved.transitions[clip.transition_boundary - 1];
      timing = { start: round(transition.start), duration: round(transition.end - transition.start) };
    }
    return !timing || (timing.start === clip.start && timing.duration === clip.duration) ? clip : { ...clip, ...timing };
  });
  return clips.every((clip, index) => clip === draft.clips[index]) ? draft : { ...draft, clips };
}

/** 调整起点（秒，毫秒精度）；片段只能整体移动，时长不变。 */
export function moveClip(draft: Draft, id: string, start: number): Draft {
  return { ...draft, clips: draft.clips.map((clip) => clip.id === id ? { ...clip, start: Math.round(start * 1000) / 1000 } : clip) };
}

/** 移除一次摆放，其余片段的先后（叠放层级）不变。 */
export function removeClip(draft: Draft, id: string): Draft {
  const next = { ...draft, clips: draft.clips.filter((clip) => clip.id !== id) };
  return draft.clips.some((clip) => clip.id === id && clip.transition_boundary !== undefined) ? compactTransitions(next) : next;
}

/** 修改这次摆放的一个参数；undefined 表示恢复资产默认值。 */
export function setClipParameter(draft: Draft, id: string, key: string, value: ParameterValue | undefined): Draft {
  return { ...draft, clips: draft.clips.map((clip) => {
    if (clip.id !== id) return clip;
    const parameters = { ...clip.parameters };
    if (value === undefined) delete parameters[key];
    else parameters[key] = value;
    return { ...clip, parameters };
  }) };
}

/** 合并宿主变换；字段为 undefined 时恢复默认值。 */
export function setClipTransform(draft: Draft, id: string, patch: Partial<Record<TransformField, number | undefined>>): Draft {
  return { ...draft, clips: draft.clips.map((clip) => {
    if (clip.id !== id) return clip;
    const transform: ClipTransform = { ...clip.transform };
    for (const [name, value] of Object.entries(patch) as [TransformField, number | undefined][]) {
      if (value === undefined) delete transform[name];
      else transform[name] = value;
    }
    return { ...clip, transform };
  }) };
}
