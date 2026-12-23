/** 分镜批量任务按服务持久化原始提交内容、幂等键与进度。桌面端走原生设置文件（内置服务固定键），多标签页按 requestId 串行合并防止互覆。 */
import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { readSettings, saveSettings } from "@/features/settings/api";
import { createComposition, getComposition, type CompositionTask } from "@/features/video_composition/api";

interface Plan {
  label: string;
  payload: Record<string, unknown>;
}

export interface BatchJob extends Plan {
  requestId: string;
  taskId: string | null;
  status: "submitting" | "error" | CompositionTask["status"];
  stage: string;
  videoUrl: string | null;
  error: string | null;
}

interface StorageScope {
  key: string;
  tauri: boolean;
}

/** 规范化批量记录，只恢复有完整请求的条目；关闭前未拿到任务 ID 的请求标为待确认。 */
function parseJobs(serialized: unknown, markUnconfirmed = false): BatchJob[] {
  if (typeof serialized !== "string" || !serialized) return [];
  try {
    const rows: BatchJob[] = JSON.parse(serialized);
    if (!Array.isArray(rows)) return [];
    return rows
      .filter(
        (row) =>
          row &&
          typeof row.requestId === "string" &&
          row.requestId &&
          typeof row.label === "string" &&
          Array.isArray(row.payload?.materials) &&
          typeof row.stage === "string" &&
          (row.taskId === null || typeof row.taskId === "string") &&
          ["submitting", "error", "queued", "processing", "succeeded", "failed"].includes(row.status),
      )
      .map((row) => (markUnconfirmed && !row.taskId ? { ...row, status: "error", stage: "待确认" } : row));
  } catch {
    return [];
  }
}

/** 仅轮询已受理且尚未结束的任务。 */
function active(row: BatchJob) {
  return Boolean(row.taskId && (row.status === "queued" || row.status === "processing"));
}

/** 桌面内置后端使用固定键 embedded，避免重启随机端口或 Windows 随机页面源导致已存批次失联。 */
export async function resolveBatchScope(serviceBase: string): Promise<StorageScope> {
  const normalized = serviceBase.trim().replace(/\/+$/, "");
  if (isTauri()) {
    const settings = await readSettings();
    const scope = !settings.$client?.api_url ? "embedded" : normalized;
    return { key: `$overlay_batch:${scope}`, tauri: true };
  }
  return { key: `imv.client_overlay.batch.v1:${normalized}`, tauri: false };
}

/** 从对应持久化后端读取最新批次快照。 */
async function readLedger(scope: StorageScope, markUnconfirmed = false): Promise<BatchJob[]> {
  if (scope.tauri) {
    const settings = await readSettings();
    return parseJobs(settings[scope.key]?.jobs, markUnconfirmed);
  }
  return parseJobs(window.localStorage.getItem(scope.key), markUnconfirmed);
}

// 同一页面内按作用域串行落盘，浏览器多标签页再通过 Web Locks 互斥读取与合并，避免旧标签页覆盖新批次。
const writeQueues = new Map<string, Promise<unknown>>();

/** 在串行锁内读取最新快照、执行增量变更并写回，返回合并后的最新列表。 */
function mutateLedger(
  scope: StorageScope,
  transform: (latest: BatchJob[]) => BatchJob[],
): Promise<BatchJob[]> {
  const previous = writeQueues.get(scope.key) ?? Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(async () => {
      if (scope.tauri) {
        const latest = await readLedger(scope);
        const updated = transform(latest);
        await saveSettings(scope.key, { jobs: JSON.stringify(updated) });
        return updated;
      }
      const apply = () => {
        const latest = parseJobs(window.localStorage.getItem(scope.key));
        const updated = transform(latest);
        window.localStorage.setItem(scope.key, JSON.stringify(updated));
        return updated;
      };
      if (typeof navigator !== "undefined" && navigator.locks) {
        return navigator.locks.request(scope.key, apply);
      }
      return apply();
    });
  writeQueues.set(scope.key, next);
  return next;
}

/** 串行保存并发返回的各行进度，切换服务或卸载后丢弃旧响应。 */
export function useOverlayBatch(serviceBase: string, appendLog: (line: string) => void) {
  const normalizedBase = serviceBase.trim().replace(/\/+$/, "");
  const [batchJobs, setBatchJobs] = useState<BatchJob[]>(() =>
    isTauri() ? [] : parseJobs(window.localStorage.getItem(`imv.client_overlay.batch.v1:${normalizedBase}`), true),
  );
  const [submittingBatch, setSubmittingBatch] = useState(false);
  const [batchError, setBatchError] = useState("");
  const jobs = useRef<BatchJob[]>(batchJobs);
  const scopeRef = useRef<StorageScope>({
    key: `imv.client_overlay.batch.v1:${normalizedBase}`,
    tauri: isTauri(),
  });
  const scopePromiseRef = useRef<Promise<StorageScope> | null>(null);
  const requests = useRef<AbortController | null>(null);
  const refreshing = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    requests.current = controller;
    setBatchError("");
    setSubmittingBatch(false);
    refreshing.current = false;

    const loadScope = resolveBatchScope(serviceBase).then(async (scope) => {
      if (controller.signal.aborted) return scope;
      scopeRef.current = scope;
      const restored = await readLedger(scope, true);
      if (controller.signal.aborted) return scope;
      jobs.current = restored;
      setBatchJobs(restored);
      return scope;
    });
    scopePromiseRef.current = loadScope;
    void loadScope.catch(() => {
      if (!controller.signal.aborted) {
        setBatchError("无法读取本地批量任务记录，请检查本机存储权限。");
      }
    });
    return () => controller.abort();
  }, [serviceBase]);

  /** 获取当前服务的持久化作用域（桌面端等待设置文件读取完成）。 */
  async function getScope(): Promise<StorageScope> {
    if (scopePromiseRef.current) {
      return scopePromiseRef.current;
    }
    return resolveBatchScope(serviceBase);
  }

  /** 按 requestId 增量合并单行进度，不覆盖其他标签页并发新增的批次。 */
  async function update(requestId: string, patch: Partial<BatchJob>) {
    const signal = requests.current?.signal;
    const scope = await getScope();
    if (signal?.aborted) return;
    try {
      const merged = await mutateLedger(scope, (latest) => {
        const exists = latest.some((row) => row.requestId === requestId);
        if (exists) {
          return latest.map((row) => (row.requestId === requestId ? { ...row, ...patch } : row));
        }
        const local = jobs.current.find((row) => row.requestId === requestId);
        return local ? [...latest, { ...local, ...patch }] : latest;
      });
      if (signal?.aborted) return;
      jobs.current = merged;
      setBatchJobs(merged);
    } catch {
      if (signal?.aborted) return;
      const fallback = jobs.current.map((row) => (row.requestId === requestId ? { ...row, ...patch } : row));
      jobs.current = fallback;
      setBatchJobs(fallback);
      setBatchError("批量进度未保存，请检查本地存储。");
    }
  }

  /** 以实际 POST 内容在锁内与最新存储对齐，跳过已受理的行，只为新方案分配 UUID；最多同时发起三次提交。 */
  async function submitBatch(plans: Plan[]) {
    if (submittingBatch || !plans.length) return;
    setBatchError("");
    const signal = requests.current?.signal;
    if (!signal || signal.aborted) return;

    let scope: StorageScope;
    try {
      scope = await getScope();
    } catch {
      setBatchError("无法读取本地批量任务记录，请检查本机存储后重试。");
      return;
    }
    if (signal.aborted) return;

    const pending: BatchJob[] = [];
    try {
      const merged = await mutateLedger(scope, (latest) => {
        pending.length = 0;
        const byPayload = new Map(latest.map((job) => [JSON.stringify(job.payload), job]));
        for (const { label, payload } of plans) {
          const signature = JSON.stringify(payload);
          const previous = byPayload.get(signature);
          if (previous?.taskId || previous?.status === "submitting") continue;
          const job: BatchJob = {
            label,
            payload,
            requestId: previous?.requestId ?? crypto.randomUUID(),
            taskId: null,
            status: "submitting",
            stage: "submitting",
            videoUrl: null,
            error: null,
          };
          byPayload.set(signature, job);
          pending.push(job);
        }
        return pending.length ? [...byPayload.values()] : latest;
      });
      if (signal.aborted) return;
      jobs.current = merged;
      setBatchJobs(merged);
    } catch {
      if (!signal.aborted) setBatchError("无法保存批量请求，请检查本地存储后重新提交。");
      return;
    }

    if (!pending.length) {
      setBatchError("所选方案已受理，可在下方查看进度。重新制作前请先清除已结束的任务。");
      return;
    }

    setSubmittingBatch(true);
    let cursor = 0;
    /** 每次从本次未确认列表领取一行，原样重试也复用同一 requestId。 */
    const worker = async () => {
      while (!signal.aborted && cursor < pending.length) {
        const { requestId, label, payload } = pending[cursor++];
        try {
          const taskId = await createComposition({ ...payload, requestId }, serviceBase, signal);
          if (signal.aborted) return;
          if (!taskId) throw new Error("未收到任务 ID");
          await update(requestId, { taskId, status: "queued", stage: "queued" });
          appendLog(`${label} 已受理: ${taskId}`);
        } catch (error) {
          if (signal.aborted) return;
          const message = error instanceof Error ? error.message : String(error);
          await update(requestId, { status: "error", stage: "待确认", error: message });
          appendLog(`${label} 提交未确认: ${message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, pending.length) }, worker));
    if (!signal.aborted) setSubmittingBatch(false);
  }

  /** 自动和手动查询共用同一轮，个别查询失败保留原状态供下轮继续。 */
  async function refreshBatchJobs() {
    if (refreshing.current) return;
    const signal = requests.current?.signal;
    if (!signal || signal.aborted) return;
    refreshing.current = true;
    try {
      await Promise.all(
        jobs.current.filter(active).map(async (row) => {
          try {
            const next = await getComposition(row.taskId!, signal, serviceBase);
            if (signal.aborted || next.taskId !== row.taskId) return;
            await update(row.requestId, {
              status: next.status,
              stage: next.stage,
              videoUrl: next.result?.videoUrl ?? null,
              error: next.error ? `${next.error.code}: ${next.error.message}` : null,
            });
          } catch {
            // 断网时即使整轮无状态变化，下一轮仍由定时器触发。
          }
        }),
      );
    } finally {
      if (!signal.aborted) refreshing.current = false;
    }
  }

  const hasActive = batchJobs.some(active);
  useEffect(() => {
    if (!hasActive) return;
    const timer = window.setInterval(() => void refreshBatchJobs(), 5000);
    return () => window.clearInterval(timer);
  }, [hasActive, serviceBase]);

  /** 仅移除当前视图已知的终态记录，保留未确认、进行中以及其他标签页新增的批次。 */
  async function clearFinished() {
    setBatchError("");
    const signal = requests.current?.signal;
    const removableIds = new Set(
      jobs.current.filter((row) => row.taskId && !active(row)).map((row) => row.requestId),
    );
    if (!removableIds.size) return;
    try {
      const scope = await getScope();
      if (signal?.aborted) return;
      const merged = await mutateLedger(scope, (latest) =>
        latest.filter((row) => !removableIds.has(row.requestId)),
      );
      if (signal?.aborted) return;
      jobs.current = merged;
      setBatchJobs(merged);
    } catch {
      if (!signal?.aborted) setBatchError("清理批量记录失败，请检查本地存储。");
    }
  }

  return { batchJobs, submittingBatch, batchError, submitBatch, refreshBatchJobs, clearFinished };
}
