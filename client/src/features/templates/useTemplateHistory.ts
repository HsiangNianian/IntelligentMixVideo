/** 模板草稿的本地撤销与重做。复用不可变草稿，连续输入或拖动只记录操作前的状态。 */
import { useRef, useState, type HTMLAttributes } from "react";
import type { Draft, TextRole } from "./model";
import type { InspectorTab } from "./TemplateInspector";

/** 恢复草稿时同步还原编辑对象、文字资产的作用对象和本次随机转场选择。 */
interface Snapshot {
  draft: Draft;
  target: string | null;
  lastTextTrack: string | null;
  textTarget: TextRole;
  inspectorPage: "objects" | "layout";
  inspectorTab: InspectorTab;
  spriteTab: InspectorTab;
  transitionRandom: readonly [number, number];
}

/** 两边的栈顶都是下一步要恢复的状态。 */
interface History {
  past: Snapshot[];
  future: Snapshot[];
}

/** 单个模板最多保留最近 100 次操作，不缓存媒体或目录。 */
const LIMIT = 100;

/** 表单捕获阶段划分连续操作，子控件仍逐次更新预览。切换模板和历史跳转均结束当前操作。 */
export function useTemplateHistory(current: Snapshot | null, restore: (snapshot: Snapshot) => void) {
  const [history, setHistory] = useState<History>({ past: [], future: [] });
  const group = useRef<{ control: Element; kind: "input" | "pointer" | "key"; key?: string; before?: { history: History; value: string } } | null>(null);

  /** 只在第一次有效修改时压栈；同一操作回到原值时连同原重做记录一起恢复。 */
  function record(next: Draft) {
    if (!current || current.draft === next) return;
    const value = JSON.stringify(next);
    const editing = group.current;
    if (editing?.before) {
      if (value === editing.before.value) {
        setHistory(editing.before.history);
        editing.before = undefined;
      }
      return;
    }
    const previous = JSON.stringify(current.draft);
    if (value === previous) return;
    if (editing) editing.before = { history, value: previous };
    setHistory({ past: [...history.past.slice(1 - LIMIT), current], future: [] });
  }

  /** 撤销和重做只切换本地快照，不改变上次保存的模板及脏状态基线。 */
  function step(direction: "undo" | "redo") {
    const undo = direction === "undo";
    const next = (undo ? history.past : history.future).at(-1);
    if (!next || !current) return;
    finish();
    setHistory(undo
      ? { past: history.past.slice(0, -1), future: [...history.future, current] }
      : { past: [...history.past, current], future: history.future.slice(0, -1) });
    restore(next);
  }

  /** 输入框失焦、拖动结束或中断后，下一次编辑单独入栈。 */
  function finish() {
    group.current = null;
  }

  /** 只有真正换掉当前模板时才清空历史。 */
  function reset() {
    finish();
    setHistory({ past: [], future: [] });
  }

  /** 指针尚未释放时不响应删除或撤销，以免打断拖动。 */
  function isDragging() {
    return group.current?.kind === "pointer";
  }

  /** 指针按下到释放为一次拖动，方向键长按到松开为一次微调，同一输入框按编辑会话合并。 */
  const bindings: HTMLAttributes<HTMLFormElement> = {
    onPointerDownCapture(event) {
      const control = (event.target as Element).closest('[data-slot="slider"], .template-preview-frame [role="slider"]');
      group.current = control ? { control, kind: "pointer" } : null;
    },
    onPointerUpCapture() { if (isDragging()) finish(); },
    onPointerCancelCapture() { if (isDragging()) finish(); },
    onLostPointerCapture() { if (isDragging()) finish(); },
    onKeyDownCapture(event) {
      const control = (event.target as Element).closest('[role="slider"]');
      if (!control || !event.key.startsWith("Arrow")) return;
      if (event.repeat && group.current?.control === control && group.current.key === event.key) return;
      group.current = { control, kind: "key", key: event.key };
    },
    // 松开 Shift 只改变移动步长，松开本次方向键才结束微调。
    onKeyUpCapture(event) { if (group.current?.kind === "key" && group.current.key === event.key) finish(); },
    onChangeCapture(event) {
      const control = event.target;
      // Radix 滑块用隐藏文本框派发同步事件，不能把它当作用户切换了输入框。
      if (control.closest('[data-slot="slider"]')) return;
      if (control instanceof HTMLTextAreaElement || (control instanceof HTMLInputElement && ["text", "number", "color"].includes(control.type))) {
        if (group.current?.control !== control) group.current = { control, kind: "input" };
      }
    },
    onBlurCapture(event) { if (group.current?.control === event.target) finish(); },
    onClickCapture(event) { if (group.current?.control !== event.target) finish(); },
  };
  return { record, step, reset, finish, isDragging, bindings, canUndo: !!history.past.length, canRedo: !!history.future.length };
}
