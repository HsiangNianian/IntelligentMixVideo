/** 操练场只持久化当前表单、在途任务和最近成片；按后端隔离，桌面复用原生设置文件。 */
import { isTauri } from "@tauri-apps/api/core";
import { readSettings, saveSettings } from "@/features/settings/api";
import type { CompositionMode, CompositionTask } from "./api";

export type PlaygroundState = {
  mode: CompositionMode;
  styleId: string;
  pendingSubmission: { requestId: string; mode: CompositionMode; styleId: string; templateName: string } | null;
  task: CompositionTask | null;
  taskMode: CompositionMode;
  taskStyleId: string;
  taskTemplateName: string;
  video: { mode: CompositionMode; taskId: string; styleId: string; templateName: string; videoUrl: string; durationSeconds: number } | null;
};

/** 每次返回独立空状态，尚未选择的模板不猜默认值。 */
export function emptyPlayground(): PlaygroundState {
  return { mode: "standard", styleId: "", pendingSubmission: null, task: null, taskMode: "standard", taskStyleId: "", taskTemplateName: "", video: null };
}

/** 旧记录没有样本字段时沿用 IP口播；未知模式视为损坏，保留原记录供用户重置。 */
function restoredMode(value: unknown): CompositionMode {
  if (value === undefined) return "standard";
  if (value === "standard" || value === "materials_voice" || value === "materials_silent") return value;
  throw new Error("操练场样本模式无效");
}

/** 恢复旧版字段并校验待确认提交；损坏记录保持原样，供用户主动重置。 */
function restoredState(serialized: unknown, key: string): PlaygroundState {
  if (!serialized) return emptyPlayground();
  try {
    const saved = JSON.parse(String(serialized)) as PlaygroundState;
    if (typeof saved.styleId !== "string" || !("task" in saved) || !("video" in saved)) throw new Error();
    const pending = saved.pendingSubmission;
    if (pending != null && (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(pending.requestId)
      || typeof pending.styleId !== "string" || typeof pending.templateName !== "string"
      || pending.mode === undefined || restoredMode(pending.mode) !== pending.mode)) throw new Error();
    return { ...emptyPlayground(), ...saved, pendingSubmission: pending ?? null,
      mode: restoredMode(saved.mode), taskMode: restoredMode(saved.taskMode),
      video: saved.video ? { ...saved.video, mode: restoredMode(saved.video.mode) } : null };
  } catch {
    // 保留原始记录；只将已确定的作用域交给页面，供用户主动重置。
    throw Object.assign(new Error("操练场本地记录无法读取"), { key });
  }
}

/** 内置后端用固定键，避免随机监听端口使重启后的记录失联。 */
export async function loadPlayground(address: string): Promise<{ key: string; state: PlaygroundState }> {
  const settings = await readSettings();
  const scope = isTauri() && !settings.$client?.api_url ? "embedded" : address.replace(/\/+$/, "");
  const key = `$playground:${scope}`;
  return { key, state: restoredState(isTauri() ? settings[key]?.state : localStorage.getItem(key), key) };
}

/** 其他页面已保存新记录时携带其状态返回，阻止旧表单或轮询结果覆盖。 */
export class PlaygroundConflict extends Error {
  /** 保存冲突时让工作区恢复较新记录，继续查询该记录的任务。 */
  constructor(readonly state: PlaygroundState) {
    super("其他页面已更新操练场，已载入最新记录，请重试。");
  }
}

// 同一页面中的选择与查询可同时保存；按触发顺序落盘，旧请求不能覆盖新选择。
let writes: Promise<void> = Promise.resolve();

/** 浏览器也保留本页状态；失败交给界面，不静默声称下次能恢复。 */
export function savePlayground(key: string, state: PlaygroundState, expected?: PlaygroundState): Promise<void> {
  const serialized = JSON.stringify(state);
  writes = writes.catch(() => {}).then(async () => {
    if (isTauri()) await saveSettings(key, { state: serialized });
    else {
      /** 锁内读取与比较，避免并发标签页同时认领新提交；无 Web Locks 时仍检查过期快照。 */
      const write = () => {
        if (expected) {
          const latest = restoredState(localStorage.getItem(key), key);
          if (JSON.stringify(latest) !== JSON.stringify(expected)) throw new PlaygroundConflict(latest);
        }
        localStorage.setItem(key, serialized);
      };
      if (navigator.locks) await navigator.locks.request(key, write);
      else write();
    }
  });
  return writes;
}
