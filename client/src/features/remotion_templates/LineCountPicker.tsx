/** 新会话的物理行数选择：浮层内用离散滑动条选择自动或指定行数；双语按中英合计，仅提供两行和四行。 */
import { AlignLeft, ChevronDown, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Slider } from "@/components/ui/slider";
import { Hint } from "@/components/Hint";
import type { NewWork } from "./model";

/** 行数由聊天面板持有，随首次请求提交；禁用时同时锁住浮层中仍打开的控件。 */
interface Props {
  value: NewWork["lineCount"];
  bilingual: boolean;
  disabled: boolean;
  onChange: (value: NewWork["lineCount"]) => void;
}

/** 自动不限制 Agent；指针、键盘和档位按钮都更新同一选择，不引入额外的确认步骤。 */
export function LineCountPicker({ value, bilingual, disabled, onChange }: Props) {
  const choices: NewWork["lineCount"][] = bilingual ? [null, 2, 4] : [null, 1, 2, 3, 4];
  const label = value === null ? "自动" : `${value} 行`;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label="选择行数"
          className="h-8 w-full justify-between gap-1.5 rounded-xl border border-line bg-raised/70 px-3 text-xs font-normal text-fg-muted hover:border-line-strong hover:bg-hover/60 hover:text-fg"
        >
          <span className="text-fg-muted">行数</span>
          <span className="ml-auto flex items-center gap-1.5 font-medium text-fg">
            <span>{label}</span>
            <ChevronDown className="size-3.5 text-fg-subtle opacity-60" />
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-72 max-w-[calc(100vw-2rem)] rounded-2xl p-5" aria-label="行数选择">
        <div className="flex items-start justify-between gap-3">
          <AlignLeft aria-hidden="true" className="mt-1 size-5 text-muted-foreground" />
          <div className="text-center">
            <output className="block text-lg font-medium" aria-live="polite">{label}</output>
            <p className="mt-1 text-xs text-muted-foreground">{bilingual ? "中英文合计行数" : "文字行数"}</p>
          </div>
          <Hint label="重置为自动">
            <Button type="button" variant="ghost" size="icon-xs" aria-label="重置为自动" disabled={disabled || value === null} onClick={() => onChange(null)}>
              <RotateCcw className="size-4" />
            </Button>
          </Hint>
        </div>
        <Slider
          label="字效行数" aria-valuetext={label} disabled={disabled}
          min={0} max={choices.length - 1} step={1} value={[choices.indexOf(value)]}
          onValueChange={([index]) => onChange(choices[index])}
          className="mt-5 py-1 [&_[data-slot=slider-track][data-orientation=horizontal]]:h-7 [&_[data-slot=slider-range]]:bg-foreground [&_[data-slot=slider-thumb]]:size-9 [&_[data-slot=slider-thumb]]:border-border [&_[data-slot=slider-thumb]]:bg-foreground"
        />
        <div className="mt-2 flex justify-between">
          {choices.map((count) => (
            <Button key={count ?? "auto"} type="button" variant="ghost" size="sm" disabled={disabled} aria-pressed={count === value}
              className="h-7 min-w-0 px-2 text-xs text-muted-foreground aria-pressed:text-foreground" onClick={() => onChange(count)}>
              {count === null ? "自动" : `${count} 行`}
            </Button>
          ))}
        </div>
        <p className="mt-2 text-center text-xs text-muted-foreground">{bilingual ? "2 行为一组中英，4 行为两组" : "自动按描述和参考图安排"}</p>
      </PopoverContent>
    </Popover>
  );
}
