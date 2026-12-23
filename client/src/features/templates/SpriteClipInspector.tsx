/**
 * 模板里一次 Remotion 摆放的设置，只影响这次摆放、不改资产：字效调示例文字或气泡固定文字（多行字效逐行填写、双语字效中英各一行，
 * 用换行连接）、字号、字体与字重（双栏逐栏设置，与字效工作区的配置参数相同）、特效的开关、作用位置与时长、水平/垂直位置（百分比，与 IMS 文字一致）与关键词；
 * 滤镜与转场调强度，视频特效调位置、缩放、旋转与不透明度，并设置起点或所占交界处。
 * 颜色、速度与动画外观等资产内部参数不在这里调，说明原因并提供回字效工作区的入口；这些参数已有的覆盖仍生效，可在此恢复默认。
 * 修改只进入草稿，随模板保存时服务端再按发布契约检查。
 */
import { useState, type ReactNode } from "react";
import { Bold, Italic, RotateCcw, Strikethrough, Underline, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Hint } from "@/components/Hint";
import { cn } from "@/lib/utils";
import { ParameterControl, withLine, type ParameterValue } from "@/components/ParameterControl";
import { SpriteKind } from "@/generated/imv/sprite/v1/sprite_pb";
import type { SpriteAsset } from "@/features/sprites/model";
import { CATEGORIES, EFFECT_PARAMETER, TEMPLATE_KEYWORD_PARAMETERS, categoryOf, contentLines, instanceTransformFields, isInstanceParameter, percentToPixels, pixelsToPercent, transformField, type TransformField } from "@/features/sprites/parameters";
import { textKey, textRoles, singleRowText, type EffectTrack, type RemotionClip } from "./model";
import { BOUND_TEXT_PARAMETERS, type bindClip } from "./clips";
import { TrackTiming } from "./TrackTiming";
import type { InspectorTab } from "./TemplateInspector";
import { fixedTextTrack, trackLabel, type ResolvedTrack } from "./tracks";
import { ObjectIcon } from "./EffectAssets";

/** 关键词页签里的参数：关键词与六个样式选项；字效自带的关键词效果参数属于资产本身，不在模板里修改。 */
const isKeywordParameter = (key: string) => TEMPLATE_KEYWORD_PARAMETERS.includes(key);
/** 字效必备的关键词样式参数，与服务端 `categories.TEXT_KEYWORDS` 一致；缺任何一个即为早于该契约发布的字效。 */
const KEYWORD_STYLE_KEYS = ["keywordBold", "keywordItalic", "keywordUnderline", "keywordStrikeout", "keywordColor", "keywordSize"];
/** 关键词颜色（空串沿用文字颜色）与字号（0 沿用文字字号）的开关打开时的初值与字号下限，与 IMV 模板一致。 */
const KEYWORD_COLOR_ON = "#FFFF00";
const KEYWORD_SIZE_MIN = 12;
/** 关键词局部样式开关：这四个布尔参数合并为一组切换按钮。 */
const KEYWORD_STYLES = [
  ["keywordBold", "加粗", Bold],
  ["keywordItalic", "斜体", Italic],
  ["keywordUnderline", "下划线", Underline],
  ["keywordStrikeout", "删除线", Strikethrough],
] as const;

/** 示例文字允许的最大长度，与 IMS 标题、字幕一致。 */
const SAMPLE_MAX_LENGTH = { title: 60, subtitle: 100 } as const;

/** 每种语言共享发布时的总字数上限，空的末行不占用文案长度。 */
function FixedTextInput({ label, value, lines, maxLength, onChange }: {
  label: string; value: string; lines: number; maxLength?: number; onChange: (value: string) => void;
}) {
  const parts = value.split("\n");
  const [tooLong, setTooLong] = useState(false);
  const overLimit = maxLength !== undefined && Array.from(value).length > maxLength;
  return <fieldset className="space-y-1.5">
    <legend className="text-xs">{label}</legend>
    {Array.from({ length: lines }, (_, index) => (
      <Input key={index} aria-label={lines > 1 ? `${label}第 ${index + 1} 行` : label}
        placeholder={lines > 1 ? `第 ${index + 1} 行` : label} value={parts[index] ?? ""}
        onChange={(event) => {
          const next = withLine(value, lines, index, event.target.value).replace(/\n+$/, "");
          const exceeds = maxLength !== undefined && Array.from(next).length > maxLength;
          setTooLong(exceeds);
          // 从标题转来的长文案可以逐字删减，不截断用户原文。
          if (!exceeds || (overLimit && next.length < value.length)) onChange(next);
        }} />
    ))}
    {overLimit ? <p role="alert" className="text-xs text-destructive">请将{label}缩短到 {maxLength} 个字符以内。</p>
      : tooLong ? <p role="alert" className="text-xs text-destructive">{label}最多 {maxLength} 个字符，已保留原文。</p>
      : !value.trim() && <p role="alert" className="text-xs text-destructive">请填写{label}</p>}
  </fieldset>;
}

/** 选中片段的右栏；工作区控制页签以支持历史恢复，资产不可用时提示用快捷键移除。 */
export function SpriteClipInspector({ clip, asset, tab, onTabChange, duration, textTrack, textTracks, textResolved, onSample, onEnglishSample, onTextTiming, onOpenRemotion, onParameter, onTransform, onStart, onBind, onConvert, appearanceControls, onClose }: {
  clip: RemotionClip;
  asset: SpriteAsset | undefined;
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  duration: number | undefined;
  /** 字效作用的标题或字幕对象：示例文字与时间属于它，字效只是显示它。 */
  textTrack?: EffectTrack;
  textTracks?: EffectTrack[];
  textResolved?: ResolvedTrack;
  onSample: (value: string) => void;
  /** 双语字效下栏写入气泡固定英文或所绑定对象的英文示例。 */
  onEnglishSample?: (value: string) => void;
  onTextTiming: (timing: Pick<EffectTrack, "start_mode" | "start" | "duration">) => void;
  /** 回到字效工作区修改资产本身；没有入口时不显示按钮。 */
  onOpenRemotion?: () => void;
  onParameter: (key: string, value: ParameterValue | undefined) => void;
  onTransform: (patch: Partial<Record<TransformField, number | undefined>>) => void;
  onStart: (start: number) => void;
  onBind: (binding: Parameters<typeof bindClip>[2]) => void;
  /** 将当前字效从标题、字幕或旧用途转成独立气泡，原文字对象保留。 */
  onConvert?: (asset: SpriteAsset) => void;
  /** 文字对象的双语选项，仅随外观页显示。 */
  appearanceControls?: ReactNode;
  onClose: () => void;
}) {
  const isText = asset?.kind === SpriteKind.TEXT;
  const fixed = clip.fixed_text !== undefined;
  const isTransition = asset?.kind === SpriteKind.TRANSITION_OVERLAY;
  const legacyTextTarget = clip.business_target === "title" || clip.business_target === "subtitle" ? clip.business_target : undefined;
  // 双语气泡由用户填写两种语言，绑定字效从对应的中英文对象取示例。
  const bilingual = isText && asset?.bilingual === true && textTrack?.language !== "en";
  // 作用于文字时，文字与关键词由该文字对象提供，不在这里单独设置。
  const shown = (key: string) => !(clip.text_target || legacyTextTarget || fixed) || !BOUND_TEXT_PARAMETERS.includes(key);
  // 只有字效把关键词与六个样式选项移到单独页签；关键词效果参数与其他类型里以 keyword 开头的参数都按资产内部参数处理。
  const keywordParameters = asset && isText ? asset.parameters.filter(({ field }) => isKeywordParameter(field.key) && shown(field.key)) : [];
  const styleSwitches = keywordParameters.flatMap((item) => {
    const style = KEYWORD_STYLES.find(([key]) => key === item.field.key);
    return item.field.kind === "boolean" && style ? [{ ...item, label: style[1], Icon: style[2] }] : [];
  });
  const colorItem = keywordParameters.find(({ field }) => field.key === "keywordColor" && field.kind === "string");
  const sizeItem = keywordParameters.find(({ field }) => field.key === "keywordSize" && field.kind === "integer");
  const legacyText = isText && KEYWORD_STYLE_KEYS.some((key) => !keywordParameters.some(({ field }) => field.key === key));
  const fontSize = asset?.parameters.find(({ field }) => field.key === "fontSize");
  // 模板里只开放适用的参数；资产内部参数（颜色、速度、动画时间等）回字效工作区改，已有覆盖仍列出以便恢复默认。
  const others = asset?.parameters.filter((item) => !keywordParameters.includes(item) && shown(item.field.key)) ?? [];
  const appearanceParameters = asset ? others.filter(({ field, group }) => isInstanceParameter(asset.kind, field.key, group)) : [];
  // 字效特效的开关、位置与时长单列一组，排在排版与位置之后：同一个特效（effect{k}…）的参数放在一张卡片里，自由组件同一分组的样式参数
  // 也是一张卡片（以分组名为标题）。
  const cardName = ({ field, group }: NonNullable<typeof asset>["parameters"][number]) => group || field.key.match(/^effect\d+/)?.[0];
  const effectParameters = appearanceParameters.filter((item) => item.group || EFFECT_PARAMETER.test(item.field.key));
  const effectCards = [...new Set(effectParameters.map(cardName))]
    .map((name) => ({ title: effectParameters.find((item) => item.group === name) ? name : undefined, rows: effectParameters.filter((item) => cardName(item) === name) }));
  const internalParameters = others.filter((item) => !appearanceParameters.includes(item));
  const exposedTransforms = asset ? instanceTransformFields(asset.kind) : [];
  const overriddenInternal = [
    ...internalParameters.filter(({ field }) => Object.prototype.hasOwnProperty.call(clip.parameters, field.key)).map(({ field }) => ({ key: field.key, label: field.label, restore: () => onParameter(field.key, undefined) })),
    // 目录尚未读到（或资产已被删除）时没有类型与画布可用来命名这些覆盖，等资产出现后再列出。
    ...(asset ? (["x", "y", "scale", "rotation", "opacity"] as TransformField[]).filter((name) => !exposedTransforms.includes(name) && clip.transform[name] !== undefined)
      .map((name) => { const { label } = transformField(name, asset.kind, asset.width, asset.height); return { key: name, label, restore: () => onTransform({ [name]: undefined }) }; }) : []),
  ];
  // AI 气泡字独立计时，没有业务关键词。绑定字效仍跟随标题或字幕。
  const timedText = fixed ? fixedTextTrack(clip) : isText && textTrack?.target === "title" && textTrack.language !== "en" ? textTrack : undefined;
  const tabs = [["appearance", "外观与效果"], ...(timedText ? [["timing", "时间设置"] as const] : []), ...(!fixed ? [["keyword", "关键词设置"] as const] : [])] as const;
  const activeTab = isText && tabs.some(([value]) => value === tab) ? tab : "appearance";
  // 字效可作用的文字对象；双语字效已显示中英两种语言，只列中文对象。
  const textOptions = textTracks
    ? textTracks.filter((track) => (track.target === "title" || track.target === "subtitle") && (!bilingual || track.language !== "en"))
      .map((track) => ({ value: textKey(track.target, track.language), label: trackLabel(track, textTracks), target: track.target as "title" | "subtitle", language: track.language }))
    : (["title", "subtitle"] as const).map((target) => ({ value: target, label: textRoles[target], target, language: undefined }));
  const sampleRole = textTrack?.target === "title" || textTrack?.target === "subtitle" ? textTrack.target : undefined;
  // 英文标题和字幕固定单行：即使资产是双栏字效，作用在英文上也只用它的上栏，因此示例文字只填一行。
  const singleRow = isText && textTrack?.language === "en" && (sampleRole === "title" || sampleRole === "subtitle");
  // 双语字效的下栏取所作用对象的英文文字对象：它的示例译文在这里填写，合成时同样由切片译文替换。
  const englishTrack = bilingual && sampleRole ? textTracks?.find((track) => track.target === sampleRole && track.language === "en") : undefined;
  // 多行字效逐行填写示例：字幕的连续切片逐行出现，标题按其中的换行分栏，与合成一致。
  const sampleLines = sampleRole && isText ? (singleRow ? 1 : contentLines(asset)) : 1;
  /** 参数当前值：本次摆放的覆盖优先，否则取发布默认值。 */
  const valueOf = ({ field, defaultValue }: NonNullable<typeof asset>["parameters"][number]) => clip.parameters[field.key] ?? defaultValue;
  /** 写入参数覆盖；与发布默认值相同时清除覆盖。 */
  const setValue = ({ field, defaultValue }: NonNullable<typeof asset>["parameters"][number], value: ParameterValue) =>
    onParameter(field.key, JSON.stringify(value) === JSON.stringify(defaultValue) ? undefined : value);
  /** 覆盖标识与恢复默认按钮放在参数标签行右侧，保持两者等高（20px）且下方控件占满整宽。 */
  const overrideAction = (label: string, onReset: () => void) => (
    <span className="inline-flex shrink-0 items-center gap-1">
      <span className="inline-flex h-5 items-center rounded-full bg-brand-soft/70 px-2 text-[10.5px] font-medium text-brand-soft-fg">已覆盖</span>
      <Hint label={`恢复默认：${label}`}>
        <Button type="button" variant="ghost" size="icon-xs" className="size-5 rounded-full text-fg-muted hover:text-fg" aria-label={`恢复默认：${label}`} onClick={onReset}>
          <RotateCcw className="size-3" aria-hidden="true" />
        </Button>
      </Hint>
    </span>
  );
  /** 单个参数控件，已改动时在标签行右侧附「已覆盖」与「恢复默认」。 */
  const parameterRow = ({ field, editable, defaultValue }: NonNullable<typeof asset>["parameters"][number]) => {
    const changed = Object.prototype.hasOwnProperty.call(clip.parameters, field.key);
    return (
      <ParameterControl
        key={field.key}
        field={field}
        value={changed ? clip.parameters[field.key]! : defaultValue}
        disabled={!editable}
        labelAction={changed ? overrideAction(field.label, () => onParameter(field.key, undefined)) : undefined}
        onChange={(value) => onParameter(field.key, JSON.stringify(value) === JSON.stringify(defaultValue) ? undefined : value)}
      />
    );
  };
  const category = asset ? CATEGORIES.find((item) => item.id === categoryOf(asset))?.label : undefined;
  return <section aria-label="AI 资产设置" className="min-w-0">
    <div className="flex items-start justify-between gap-2 px-4 pb-2 pt-3">
      <div className="flex min-w-0 items-center gap-2.5">
        {fixed ? <ObjectIcon target="bubble" /> : textTrack && <ObjectIcon target={textTrack.target} />}
        <div className="min-w-0"><h2 className="truncate text-[13px] font-semibold leading-5">{fixed ? "AI 气泡字" : textTrack ? trackLabel(textTrack, textTracks ?? [textTrack]) : asset?.name ?? "未找到的资产"}</h2><p title={asset?.name} className="mt-0.5 line-clamp-2 text-[11px] leading-5 text-muted-foreground">{asset ? textTrack || fixed ? `AI 字效 · ${asset.name}` : category : "资产已不可用，保存前请点击顶栏删除按钮或按 Delete 移除"}</p></div>
      </div>
      <Hint label="关闭资产设置"><Button type="button" variant="ghost" size="icon" className="size-6 shrink-0" aria-label="关闭资产设置" onClick={onClose}><X className="size-3.5" aria-hidden="true" /></Button></Hint>
    </div>
    {isText && !fixed && onConvert && <div className="px-4 pb-2">
      <Button type="button" variant="outline" size="sm" className="w-full" onClick={() => onConvert(asset)}>
        <ObjectIcon target="bubble" />转为气泡字
      </Button>
      <p className="mt-1 text-[11px] text-muted-foreground">保留文字和样式，独立设置位置和时间。{textTrack && "原文字对象恢复普通显示。"}</p>
    </div>}
    {asset && isText && <div role="tablist" aria-label="资产设置分类" className={cn("grid border-b px-4", tabs.length === 3 ? "grid-cols-3" : "grid-cols-2")}>
      {tabs.map(([value, label]) =>
        <button key={value} type="button" role="tab" aria-selected={activeTab === value} onClick={() => onTabChange(value)} className="border-b-2 border-transparent px-1 py-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring data-[selected=true]:border-primary data-[selected=true]:text-primary" data-selected={activeTab === value}>{label}</button>)}
    </div>}
    <div hidden={activeTab !== "appearance"}>{appearanceControls}
      {bilingual && !fixed && <p className="px-4 py-3 text-[11px] text-muted-foreground">双语字效同时显示中英两种语言；中英文示例仅用于预览，合成时自动翻译实际文案。</p>}
    </div>
    {asset && isText && !fixed && <fieldset hidden={activeTab !== "keyword"} className="space-y-3 px-4 py-3">
      <legend className="sr-only">关键词设置</legend>
      {legacyText && <p className="text-[11px] text-muted-foreground">这个字效发布于关键词设置之前，缺少关键词样式参数。请在字效工作区让 Agent 改出新版本并重新保存到资产。</p>}
      {styleSwitches.length > 0 && <div className="space-y-2">
        <h3 className="text-xs font-medium">关键词样式</h3>
        {/* 四种局部样式可组合，按下即开启对应参数。 */}
        <ToggleGroup type="multiple" spacing={1} className="grid w-full grid-cols-4 gap-1 rounded-full bg-raised p-1"
          value={styleSwitches.filter((item) => valueOf(item) === true).map(({ field }) => field.key)}
          onValueChange={(on) => styleSwitches.forEach((item) => {
            const value = on.includes(item.field.key);
            if (item.editable && value !== (valueOf(item) === true)) setValue(item, value);
          })}>
          {styleSwitches.map(({ field, editable, label, Icon }) => <ToggleGroupItem key={field.key} value={field.key} aria-label={label} disabled={!editable} className="h-7 w-full rounded-full border-0 bg-transparent text-fg-muted shadow-none transition-colors hover:bg-hover/60 hover:text-fg data-[state=on]:bg-brand-soft data-[state=on]:text-brand-soft-fg"><Icon aria-hidden="true" /></ToggleGroupItem>)}
        </ToggleGroup>
      </div>}
      {colorItem && <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="keyword-color-on" className="text-xs">设置关键词颜色</Label>
          <Switch id="keyword-color-on" checked={valueOf(colorItem) !== ""} disabled={!colorItem.editable} onCheckedChange={(on) => setValue(colorItem, on ? KEYWORD_COLOR_ON : "")} />
        </div>
        <div className="flex items-center gap-3">
          <input type="color" aria-label={colorItem.field.label} value={String(valueOf(colorItem) || KEYWORD_COLOR_ON)} disabled={!colorItem.editable || valueOf(colorItem) === ""}
            onChange={(event) => setValue(colorItem, event.target.value.toUpperCase())} className="h-8 w-11 shrink-0 cursor-pointer rounded-xl border border-line bg-surface p-1 transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-50" />
          <span className="font-mono text-xs tabular-nums text-fg-muted">{String(valueOf(colorItem)) || "保持文字原色"}</span>
        </div>
      </div>}
      {sizeItem && <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="keyword-size-on" className="text-xs">设置关键词字号</Label>
          <Switch id="keyword-size-on" checked={valueOf(sizeItem) !== 0} disabled={!sizeItem.editable}
            onCheckedChange={(on) => setValue(sizeItem, on ? Math.min(sizeItem.field.maximum ?? 300, Math.max(KEYWORD_SIZE_MIN, Math.round(Number(fontSize ? valueOf(fontSize) : 40)))) : 0)} />
        </div>
        <ParameterControl field={{ ...sizeItem.field, minimum: KEYWORD_SIZE_MIN }} value={valueOf(sizeItem) || KEYWORD_SIZE_MIN} disabled={!sizeItem.editable || valueOf(sizeItem) === 0}
          onChange={(value) => setValue(sizeItem, value)} />
      </div>}
      {keywordParameters.filter((item) => item !== colorItem && item !== sizeItem && !styleSwitches.some(({ field }) => field.key === item.field.key)).map(parameterRow)}
    </fieldset>}
    {asset && <>
      <fieldset hidden={activeTab !== "appearance"} className="space-y-3 border-t px-4 py-3">
        <legend className="sr-only">当前模板参数覆盖</legend>
        {clip.fixed_text !== undefined ? <>
          <FixedTextInput label={bilingual ? "固定文字（中文）" : "固定文字"} lines={contentLines(asset)}
            value={clip.fixed_text} maxLength={asset.parameters.find((item) => item.field.key === "text")?.field.maxLength} onChange={onSample} />
          {bilingual && onEnglishSample && <FixedTextInput label="固定文字（英文）" lines={contentLines(asset)}
            value={clip.fixed_text_en ?? ""} maxLength={asset.parameters.find((item) => item.field.key === "textEn")?.field.maxLength} onChange={onEnglishSample} />}
          <p className="text-[11px] text-muted-foreground">{bilingual ? "中英文按行配对。" : ""}在画面上拖动文字调整位置，拖动时间条或拉动两端调整时段。</p>
        </> : <div><h3 className="text-xs font-medium">当前模板参数覆盖</h3><p className="mt-0.5 text-[11px] text-muted-foreground">只影响这次摆放，不改资产默认值，也不影响其他模板。</p></div>}
        {sampleRole && textTrack && (bilingual ? <fieldset className="space-y-1.5">
          <legend className="text-xs">{sampleLines > 1 ? "示例文字（两组中英字幕）" : "示例文字（中文、英文各一行）"}</legend>
          {Array.from({ length: sampleLines }, (_, index) => <div key={index} className="space-y-1.5">
            <Input aria-label={sampleLines > 1 ? `示例文字（中文）第 ${index + 1} 行` : "示例文字（中文）"} placeholder="中文"
              value={sampleLines > 1 ? textTrack.editor[sampleRole].split("\n")[index] ?? "" : singleRowText(textTrack.editor[sampleRole])}
              maxLength={Math.floor((SAMPLE_MAX_LENGTH[sampleRole] - sampleLines + 1) / sampleLines)}
              onChange={(event) => onSample(sampleLines > 1 ? withLine(textTrack.editor[sampleRole], sampleLines, index, event.target.value) : event.target.value)} />
            <Input aria-label={sampleLines > 1 ? `示例文字（英文）第 ${index + 1} 行` : "示例文字（英文）"} placeholder="English"
              value={englishTrack ? sampleLines > 1 ? englishTrack.editor[sampleRole].split("\n")[index] ?? "" : singleRowText(englishTrack.editor[sampleRole]) : ""}
              maxLength={Math.floor((SAMPLE_MAX_LENGTH[sampleRole] - sampleLines + 1) / sampleLines)} disabled={!englishTrack || !onEnglishSample}
              onChange={(event) => onEnglishSample?.(sampleLines > 1 ? withLine(englishTrack?.editor[sampleRole] ?? "", sampleLines, index, event.target.value) : event.target.value)} />
          </div>)}
          <p className="text-[11px] text-muted-foreground">{sampleLines > 1 ? "上下两组各有中文与对应英文，保留各组样式。合成时按同句的连续切片成组，每组中英文同步出现。" : "双语字效上下两栏是同一句的中文与英文：合成时换成每条切片的中文与译文，两种语言同时出现。"}</p>
          {!englishTrack && <p className="text-[11px] text-destructive">还没有英文{sampleRole === "title" ? "标题" : "字幕"}：请在下方开启中英双语并填写英文示例文字，否则保存时会被拒绝。</p>}
        </fieldset> : sampleLines > 1 ? <fieldset className="space-y-1.5">
          <legend className="text-xs">示例文字（{sampleLines} 行）</legend>
          {Array.from({ length: sampleLines }, (_, index) =>
            <Input key={index} aria-label={`示例文字第 ${index + 1} 行`} placeholder={`第 ${index + 1} 行`} value={textTrack.editor[sampleRole].split("\n")[index] ?? ""}
              maxLength={Math.floor((SAMPLE_MAX_LENGTH[sampleRole] - (sampleLines - 1)) / sampleLines)}
              onChange={(event) => onSample(withLine(textTrack.editor[sampleRole], sampleLines, index, event.target.value))} />)}
          <p className="text-[11px] text-muted-foreground">{sampleRole === "subtitle"
            ? `合成时同一句里连续的 ${sampleLines} 条字幕逐行出现，最后一条结束后一起清空，再显示下一组。`
            : "合成时实际标题按其中的换行分行（多出的并入最后一行），没有换行时整段显示在第一行。"}</p>
        </fieldset> : <div className="space-y-1.5">
          <Label htmlFor={`${textTrack.id}-sample`} className="text-xs">示例文字</Label>
          <Input id={`${textTrack.id}-sample`} value={singleRow ? singleRowText(textTrack.editor[sampleRole]) : textTrack.editor[sampleRole]} maxLength={SAMPLE_MAX_LENGTH[sampleRole]} onChange={(event) => onSample(event.target.value)} />
          <p className="text-[11px] text-muted-foreground">{textRoles[sampleRole]}的文字由这个文字对象提供，合成时换成实际{sampleRole === "title" ? "标题" : "字幕"}。</p>
          {singleRow && (asset?.lines ?? 1) > 1 && <p className="text-[11px] text-muted-foreground">英文{sampleRole === "title" ? "标题" : "字幕"}固定单行：这个字效是双栏，作用在英文上只用上栏显示，下栏的字体、字重、字号比例与栏间距不参与，因此中英双语不会出现四行。</p>}
        </div>)}
        {appearanceParameters.filter((item) => !effectParameters.includes(item)).map(parameterRow)}
        {exposedTransforms.map((name) => {
          const { fallback, ...field } = transformField(name, asset.kind, asset.width, asset.height);
          // 位置像 IMS 文字一样用 0～100% 表示，存储仍是资产画布像素。
          const total = name === "x" ? asset.width : asset.height;
          const percent = name === "x" || name === "y";
          const stored = clip.transform[name];
          const current = stored ?? fallback(asset.box);
          return (
            <ParameterControl
              key={name}
              disabled={false}
              field={percent ? { ...field, label: name === "x" ? "水平位置 %" : "垂直位置 %", minimum: 0, maximum: 100 } : field}
              value={percent ? pixelsToPercent(current, total) : current}
              labelAction={stored !== undefined ? overrideAction(field.label, () => onTransform({ [name]: undefined })) : undefined}
              onChange={(value) => onTransform({ [name]: percent ? percentToPixels(value as number, total) : value as number })}
            />
          );
        })}
        {exposedTransforms.includes("x") && <p className="text-[11px] text-muted-foreground">也可以在预览画面上拖动所选资产调整位置。</p>}
        {effectCards.length > 0 && <div className="space-y-2">
          <h3 className="text-xs font-medium">特效</h3>
          {effectCards.map(({ title, rows }) => <section key={rows[0].field.key} aria-label={title} className="space-y-2.5 rounded-2xl border border-line bg-raised/40 px-3.5 py-3">
            {title && <h4 className="text-[11px] font-medium text-muted-foreground">{title}</h4>}
            {rows.map(parameterRow)}
          </section>)}
        </div>}
        {overriddenInternal.length > 0 && <div className="space-y-2 rounded-2xl border border-line bg-raised/40 px-3.5 py-3">
          <p className="text-[11px] text-muted-foreground">下列设置不在模板里调整，但这次摆放仍带着覆盖值：</p>
          {overriddenInternal.map((item) => <div key={item.key} className="flex items-center justify-between gap-2 text-xs"><span className="min-w-0 truncate">{item.label} · 已覆盖</span>
            <Button type="button" variant="ghost" size="sm" className="h-6 shrink-0 rounded-full px-2.5 text-[11px]" aria-label={`恢复默认：${item.label}`} onClick={item.restore}>恢复默认</Button></div>)}
        </div>}
      </fieldset>
      <fieldset hidden={activeTab !== "appearance"} className="space-y-2 border-t px-4 py-3">
        <legend className="sr-only">资产默认参数</legend>
        <h3 className="text-xs font-medium">资产默认参数</h3>
        <p className="text-[11px] text-muted-foreground">颜色、速度与动画外观等属于资产本身，不在模板里逐次调整。需要修改请到字效工作区生成新版本并重新保存到资产；已放进模板的这个资产不会被静默改变。</p>
        {internalParameters.length > 0 && <p className="text-[11px] text-muted-foreground">资产开放的参数：{internalParameters.map(({ field }) => field.label).join("、")}</p>}
        {onOpenRemotion && <Button type="button" variant="outline" size="sm" className="h-7 text-[11px]" onClick={onOpenRemotion}>前往字效工作区</Button>}
      </fieldset>
    </>}
    {timedText && <div hidden={activeTab !== "timing"} className="border-t"><TrackTiming track={timedText} duration={duration ?? 0} resolved={textResolved} onChange={onTextTiming} /></div>}
    {asset && (!isText || (!clip.text_target && !fixed)) && <div className="space-y-3 border-t px-4 py-3">
      {isText ? <div className="space-y-2">
        <h3 className="text-xs font-medium">作用对象</h3>
        <ToggleGroup type="single" spacing={1} className="flex w-full flex-wrap gap-1 rounded-2xl bg-raised p-1" aria-label="字效作用对象" value=""
          onValueChange={(value) => { const option = textOptions.find((item) => item.value === value); if (option) onBind({ text_target: option.target, ...(option.language ? { language: option.language } : {}) }); }}>
          {textOptions.map((option) => <ToggleGroupItem key={option.value} value={option.value} className="h-7 flex-1 rounded-full border-0 bg-transparent px-2 text-xs font-medium text-fg-muted shadow-none transition-colors hover:bg-hover/60 hover:text-fg data-[state=on]:bg-brand-soft data-[state=on]:text-brand-soft-fg">{option.label}</ToggleGroupItem>)}
        </ToggleGroup>
        <p className="text-[11px] text-muted-foreground">{legacyTextTarget ? `当前与 IMS ${textRoles[legacyTextTarget]}同时显示。重新选择作用对象后，将改为仅显示 Remotion 字效。` : "请选择作用的标题或底部字幕，否则无法保存模板。"}</p>
      </div> : isTransition ? <div className="space-y-2">
        <h3 className="text-xs font-medium">转场 {clip.transition_boundary}</h3>
        <p className="text-[11px] text-muted-foreground">使用资产自身持续时间，选择方式在「镜头转场」中设置。</p>
      </div> : <ParameterControl field={{ key: "start", label: "开始时间（秒）", kind: "number", minimum: 0, maximum: duration }} value={clip.start} disabled={false}
        onChange={(value) => onStart(value as number)} />}
    </div>}
  </section>;
}
