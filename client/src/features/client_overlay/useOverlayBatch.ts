/** 分镜批量任务按服务持久化原始提交内容、幂等键与进度。桌面端走原生设置文件（锁内 CAS 原子合并、内置服务固定键），多标签页按 requestId 串行合并防止互覆。 */
import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { readSettings, saveSettings } from "@/features/settings/api";
import { createComposition, getComposition, type CompositionTask } from "@/features/video_composition/api";

interface Plan {
  label: string;
  payload: Record<string, unknown>;
  /** 显式重试已有批次时携带原 requestId；新提交省略，由账本按 payload 去重或分配新 UUID。 */
  requestId?: string;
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

const DESKTOP_CAS_CONFLICT = "OVERLAY_BATCH_CONFLICT";
const MAX_DESKTOP_CAS_ATTEMPTS = 8;

/** 浏览器禁用站点存储时安全读取 localStorage，避免挂载工作区前直接抛出异常。 */
function readLocalStorageSafe(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** 4xx（除 408 超时与 429 限流）代表请求在创建任务前已被服务端明确拒绝，无需按原幂等键重试。 */
function isDefinitiveRejection(error: unknown): boolean {
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? Number((error as { status?: unknown }).status)
      : NaN;
  return Number.isInteger(status) && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** 规范化批量记录，只恢复有完整请求的条目；关闭前未拿到任务 ID 且非明确拒绝的请求标为待确认。 */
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
      .map((row) =>
        markUnconfirmed && !row.taskId && row.status !== "failed"
          ? { ...row, status: "error", stage: "待确认" }
          : row,
      );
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

// 同一页面内按作用域串行落盘；桌面多实例用文件锁内 CAS 重试，浏览器多标签页用 Web Locks 互斥读写。
const writeQueues = new Map<string, Promise<unknown>>();

/** 在串行锁内读取最新快照、执行增量变更并原子写回，返回合并后的最新列表。 */
function mutateLedger(
  scope: StorageScope,
  transform: (latest: BatchJob[]) => BatchJob[],
): Promise<BatchJob[]> {
  const previous = writeQueues.get(scope.key) ?? Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(async () => {
      if (scope.tauri) {
        for (let attempt = 0; attempt < MAX_DESKTOP_CAS_ATTEMPTS; attempt += 1) {
          const settings = await readSettings();
          const raw = typeof settings[scope.key]?.jobs === "string" ? settings[scope.key].jobs : "";
          const latest = parseJobs(raw);
          const updated = transform(latest);
          const serialized = JSON.stringify(updated);
          if (serialized === raw) return updated;
          try {
            await saveSettings(scope.key, { jobs: serialized, expected_jobs: raw });
            return updated;
          } catch (error) {
            const text = error instanceof Error ? error.message : String(error);
            if (text.includes(DESKTOP_CAS_CONFLICT) && attempt + 1 < MAX_DESKTOP_CAS_ATTEMPTS) {
              continue;
            }
            throw error;
          }
        }
        throw new Error(DESKTOP_CAS_CONFLICT);
      }
      const apply = () => {
        const raw = window.localStorage.getItem(scope.key) ?? "";
        const latest = parseJobs(raw);
        const updated = transform(latest);
        const serialized = JSON.stringify(updated);
        if (serialized !== raw) {
          window.localStorage.setItem(scope.key, serialized);
        }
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
    isTauri() ? [] : parseJobs(readLocalStorageSafe(`imv.client_overlay.batch.v1:${normalizedBase}`), true),
  );
  const [submittingBatch, setSubmittingBatch] = useState(false);
  const [batchError, setBatchError] = useState("");
  const jobs = useRef<BatchJob[]>(batchJobs);
  const inFlightIds = useRef<Set<string>>(new Set());
  const restoredUnconfirmedRef = useRef<Set<string>>(
    new Set(batchJobs.filter((row) => !row.taskId && row.status !== "failed").map((row) => row.requestId)),
  );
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
    inFlightIds.current.clear();
    setBatchError("");
    setSubmittingBatch(false);
    refreshing.current = false;

    const loadScope = resolveBatchScope(serviceBase).then(async (scope) => {
      if (controller.signal.aborted) return scope;
      scopeRef.current = scope;
      const restored = await readLedger(scope, true);
      if (controller.signal.aborted) return scope;
      restoredUnconfirmedRef.current = new Set(
        restored.filter((row) => !row.taskId && row.status !== "failed").map((row) => row.requestId),
      );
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
    return () => {
      controller.abort();
      inFlightIds.current.clear();
    };
  }, [serviceBase]);

  /** 获取当前服务的持久化作用域（桌面端等待设置文件读取完成）。 */
  async function getScope(): Promise<StorageScope> {
    if (scopePromiseRef.current) {
      return scopePromiseRef.current;
    }
    return resolveBatchScope(serviceBase);
  }

  /** 将磁盘上遗留的未确认 submitting 行在当前界面维持为待确认，避免其他行轮询刷新时隐藏重试入口。 */
  function presentRows(rows: BatchJob[]): BatchJob[] {
    return rows.map((row) =>
      !row.taskId &&
      row.status === "submitting" &&
      !inFlightIds.current.has(row.requestId) &&
      restoredUnconfirmedRef.current.has(row.requestId)
        ? { ...row, status: "error", stage: "待确认" }
        : row,
    );
  }

  /** 按 requestId 增量合并单行进度；若记录已被其他标签页清除则保持账本不变，防止迟到轮询将其复活。 */
  async function update(requestId: string, patch: Partial<BatchJob>) {
    const signal = requests.current?.signal;
    try {
      const scope = await getScope();
      if (signal?.aborted) return;
      const merged = await mutateLedger(scope, (latest) => {
        if (!latest.some((row) => row.requestId === requestId)) return latest;
        return latest.map((row) => (row.requestId === requestId ? { ...row, ...patch } : row));
      });
      if (signal?.aborted) return;
      const presented = presentRows(merged);
      jobs.current = presented;
      setBatchJobs(presented);
    } catch {
      if (signal?.aborted) return;
      const fallback = jobs.current.map((row) => (row.requestId === requestId ? { ...row, ...patch } : row));
      jobs.current = fallback;
      setBatchJobs(fallback);
      setBatchError("批量进度未保存，请检查本地存储。");
    }
  }

  /** 在锁内对齐最新存储：显式重试按原 requestId 续发未确认项（跳过已清除项），新提交按 payload 去重；最多 3 并发。 */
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
        const nextRows = latest.map((row) => ({ ...row }));
        const byRequestId = new Map(nextRows.map((job, idx) => [job.requestId, idx]));
        const findBySignature = (signature: string): number => {
          let fallback = -1;
          for (let i = 0; i < nextRows.length; i += 1) {
            if (JSON.stringify(nextRows[i].payload) !== signature) continue;
            if (nextRows[i].status !== "failed") return i;
            fallback = i;
          }
          return fallback;
        };

        for (const plan of plans) {
          if (plan.requestId) {
            // 显式重试：只在锁内命中仍未确认的原记录时续发，已被清除或已受理则跳过。
            const idx = byRequestId.get(plan.requestId);
            if (idx === undefined) continue;
            const saved = nextRows[idx];
            if (saved.taskId || saved.status === "failed") continue;
            if (inFlightIds.current.has(saved.requestId)) continue;
            const replay: BatchJob = {
              ...saved,
              status: "submitting",
              stage: "submitting",
              error: null,
            };
            nextRows[idx] = replay;
            pending.push(replay);
            continue;
          }

          const signature = JSON.stringify(plan.payload);
          const existingIdx = findBySignature(signature);
          const previous = existingIdx >= 0 ? nextRows[existingIdx] : undefined;
          if (previous?.taskId) continue;
          if (previous?.status === "submitting") {
            const isStaleCrashRow = restoredUnconfirmedRef.current.has(previous.requestId);
            if (inFlightIds.current.has(previous.requestId) || !isStaleCrashRow) continue;
          }
          const reusePreviousId =
            previous && !previous.taskId && previous.status !== "failed" ? previous.requestId : undefined;
          const job: BatchJob = {
            label: plan.label,
            payload: plan.payload,
            requestId: reusePreviousId ?? crypto.randomUUID(),
            taskId: null,
            status: "submitting",
            stage: "submitting",
            videoUrl: null,
            error: null,
          };
          if (existingIdx >= 0) {
            byRequestId.delete(nextRows[existingIdx].requestId);
            nextRows[existingIdx] = job;
            byRequestId.set(job.requestId, existingIdx);
          } else {
            byRequestId.set(job.requestId, nextRows.length);
            nextRows.push(job);
          }
          pending.push(job);
        }
        return pending.length ? nextRows : latest;
      });
      if (signal.aborted) return;
      const presented = presentRows(merged);
      jobs.current = presented;
      setBatchJobs(presented);
    } catch {
      if (!signal.aborted) setBatchError("无法保存批量请求，请检查本地存储后重新提交。");
      return;
    }

    if (!pending.length) {
      const isExplicitRetry = plans.every((plan) => Boolean(plan.requestId));
      setBatchError(
        isExplicitRetry
          ? "未确认记录已由其他标签页更新或清除，已同步最新状态。"
          : "所选方案已受理，可在下方查看进度。重新制作前请先清除已结束的任务。",
      );
      return;
    }

    for (const item of pending) {
      inFlightIds.current.add(item.requestId);
      restoredUnconfirmedRef.current.delete(item.requestId);
    }
    setSubmittingBatch(true);
    let cursor = 0;
    /** 每次从本次未确认列表领取一行，原样重试复用同一 requestId，4xx 确定性拒绝标记为可清理失败态。 */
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
          if (isDefinitiveRejection(error)) {
            await update(requestId, { status: "failed", stage: "已拒绝", error: message });
            appendLog(`${label} 请求被拒绝: ${message}`);
          } else {
            await update(requestId, { status: "error", stage: "待确认", error: message });
            appendLog(`${label} 提交未确认: ${message}`);
          }
        } finally {
          inFlightIds.current.delete(requestId);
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

  /** 仅移除当前视图已知的终态或确定性拒绝记录，保留未确认、进行中以及其他标签页新增的批次。 */
  async function clearFinished() {
    setBatchError("");
    const signal = requests.current?.signal;
    const removableIds = new Set(
      jobs.current
        .filter((row) => (row.taskId && !active(row)) || row.status === "failed")
        .map((row) => row.requestId),
    );
    if (!removableIds.size) return;
    try {
      const scope = await getScope();
      if (signal?.aborted) return;
      const merged = await mutateLedger(scope, (latest) =>
        latest.filter((row) => !removableIds.has(row.requestId)),
      );
      if (signal?.aborted) return;
      const presented = presentRows(merged);
      jobs.current = presented;
      setBatchJobs(presented);
    } catch {
      if (!signal?.aborted) setBatchError("清理批量记录失败，请检查本地存储。");
    }
  }

  return { batchJobs, submittingBatch, batchError, submitBatch, refreshBatchJobs, clearFinished };
}
