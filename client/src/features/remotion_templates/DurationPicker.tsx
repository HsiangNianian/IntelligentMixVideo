/**
 * 新会话发送前的预览时长选择：常用秒数下拉加自定义输入，默认 5 秒。字效的最终时长由合成时的渲染请求决定，
 * 这里只决定生成与预览的长度。只在首次请求前显示；通过 `onChange` 上报整帧数，输入无效时上报 null，由聊天面板禁止发送。
 */
import { useId, useState } from "react";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { DEFAULT_DURATION_SECONDS, DURATION_PRESETS, MAX_DURATION_SECONDS, durationFrames } from "./composition";

const CUSTOM = "custom";

interface Props {
  disabled: boolean;
  onChange: (frames: number | null) => void;
}

/**
 * 下拉选常用时长或「自定义」；自定义输入按秒解析并换算为整帧。空输入时说明范围，范围外或无法解析时显示错误，不让发送按钮无故变灰。
 * 输入框不设原生 min/max：范围按取整后的帧数判断，原生界限会与它不一致，让点击发送被浏览器拦下而 Enter 照常发送。
 */
export function DurationPicker({ disabled, onChange }: Props) {
  const [choice, setChoice] = useState(String(DEFAULT_DURATION_SECONDS));
  const [custom, setCustom] = useState("");
  // 浏览器对「-」「1e」等无法解析的数字输入只给出空值，需从 validity.badInput 区分「未填」和「填错」。
  const [rejected, setRejected] = useState(false);
  const hint = useId();
  const invalid = choice === CUSTOM && (rejected || (custom !== "" && durationFrames(Number(custom)) === null));
  const explained = invalid || custom === "";
  /** 选择预设时立即上报；切到自定义时按已输入内容上报，空输入按 0 秒视为无效。重新挂载的输入框没有残留的错误输入。 */
  function choose(value: string) {
    setChoice(value);
    setRejected(false);
    onChange(durationFrames(Number(value === CUSTOM ? custom : value)));
  }
  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-1.5", choice === CUSTOM && "col-span-2")}>
      <Select value={choice} disabled={disabled} onValueChange={choose}>
        <SelectTrigger
          size="sm"
          aria-label="预览时长"
          title="只用于生成与预览，最终时长由合成决定"
          className={cn(
            "h-8 gap-1.5 rounded-xl border border-line bg-raised/70 px-3 py-0 text-xs font-normal text-fg-muted shadow-none transition-colors hover:border-line-strong hover:bg-hover/60 hover:text-fg [&_svg]:size-3.5 [&_svg]:text-fg-subtle",
            choice === CUSTOM ? "w-auto min-w-32" : "w-full",
          )}
        >
          <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
            <span className="text-fg-muted">时长</span>
            <span className="font-medium text-fg"><SelectValue /></span>
          </span>
        </SelectTrigger>
        <SelectContent>
          {DURATION_PRESETS.map((seconds) => <SelectItem key={seconds} value={String(seconds)}>{seconds} 秒</SelectItem>)}
          <SelectItem value={CUSTOM}>自定义</SelectItem>
        </SelectContent>
      </Select>
      {choice === CUSTOM && (
        <>
          <Input
            type="number"
            inputMode="decimal"
            step="any"
            aria-label="自定义预览时长（秒）"
            aria-invalid={invalid}
            aria-describedby={explained ? hint : undefined}
            placeholder="秒"
            disabled={disabled}
            value={custom}
            className="h-8 w-20 rounded-xl px-2.5 text-xs"
            onChange={(event) => {
              setCustom(event.target.value);
              onChange(durationFrames(Number(event.target.value)));
            }}
            onInput={(event) => setRejected(event.currentTarget.validity.badInput)}
          />
          {explained && (
            <span id={hint} role={invalid ? "alert" : undefined} className={cn("basis-full text-xs", invalid ? "text-destructive" : "text-muted-foreground")}>
              请输入不超过 {MAX_DURATION_SECONDS} 秒、至少 1 帧的时长
            </span>
          )}
        </>
      )}
    </div>
  );
}
