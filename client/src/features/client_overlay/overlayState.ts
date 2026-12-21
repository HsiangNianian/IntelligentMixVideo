/** 端侧叠加工作区的轻量持久化状态：按服务地址保存待确认幂等键与活跃 IMS 任务，支持弱网重载恢复。 */
import type { CompositionTask } from "@/features/video_composition/api";

export interface PersistedOverlayState {
  pendingRequestId: string | null;
  pendingSignature: string | null;
  activeTask: CompositionTask | null;
}

const STORAGE_PREFIX = "imv.client_overlay.v1:";

/** 生成按服务地址隔离的 localStorage 键名。 */
function storageKey(serviceBase: string): string {
  return `${STORAGE_PREFIX}${serviceBase.trim().replace(/\/+$/, "")}`;
}

/** 校验持久化任务对象的基本结构，防止损坏存储导致渲染崩溃。 */
function isValidTask(value: unknown): value is CompositionTask {
  if (!value || typeof value !== "object") return false;
  const task = value as Record<string, unknown>;
  return (
    typeof task.taskId === "string" &&
    task.taskId.length > 0 &&
    (task.status === "queued" || task.status === "processing" || task.status === "succeeded" || task.status === "failed") &&
    typeof task.stage === "string"
  );
}

/** 读取当前服务保存的幂等键与活跃任务；存储不可用或内容损坏时安全回退为空状态。 */
export function loadOverlayState(serviceBase: string): PersistedOverlayState {
  try {
    const raw = window.localStorage.getItem(storageKey(serviceBase));
    if (!raw) return { pendingRequestId: null, pendingSignature: null, activeTask: null };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      pendingRequestId: typeof parsed.pendingRequestId === "string" && parsed.pendingRequestId ? parsed.pendingRequestId : null,
      pendingSignature: typeof parsed.pendingSignature === "string" && parsed.pendingSignature ? parsed.pendingSignature : null,
      activeTask: isValidTask(parsed.activeTask) ? parsed.activeTask : null,
    };
  } catch {
    return { pendingRequestId: null, pendingSignature: null, activeTask: null };
  }
}

/** 持久化当前服务的幂等键与活跃任务，供页面刷新或移动端重载后继续查询或安全重试。 */
export function saveOverlayState(serviceBase: string, state: PersistedOverlayState): void {
  try {
    window.localStorage.setItem(storageKey(serviceBase), JSON.stringify(state));
  } catch {
    // 隐私模式或配额不足时降级为内存态，不中断合成流程。
  }
}
