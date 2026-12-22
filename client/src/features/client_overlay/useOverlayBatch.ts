/** 分镜批量任务按服务保存原始提交内容、幂等键与进度。重载只恢复查询，未确认提交由用户重试。 */
import { useEffect, useRef, useState } from "react";
import { createComposition, getComposition, type CompositionTask } from "@/features/video_composition/api";

interface Plan {
  label: string;
  payload: Record<string, unknown>;
}

interface BatchJob extends Plan {
  requestId: string;
  taskId: string | null;
  status: "submitting" | "error" | CompositionTask["status"];
  stage: string;
  videoUrl: string | null;
  error: string | null;
}

/** 只恢复有完整请求的记录。页面关闭前未拿到任务 ID 的请求可能已经受理。 */
function restoreJobs(key: string): BatchJob[] {
  try {
    const rows: BatchJob[] = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    return rows.filter((row) =>
      row && typeof row.requestId === "string" && row.requestId && typeof row.label === "string" &&
      Array.isArray(row.payload?.materials) && typeof row.stage === "string" &&
      (row.taskId === null || typeof row.taskId === "string") &&
      ["submitting", "error", "queued", "processing", "succeeded", "failed"].includes(row.status),
    ).map((row) => row.taskId ? row : { ...row, status: "error", stage: "待确认" });
  } catch {
    return [];
  }
}

/** 仅轮询已受理且尚未结束的任务。 */
function active(row: BatchJob) {
  return row.taskId && (row.status === "queued" || row.status === "processing");
}

/** 串行保存并发返回的各行进度，切换服务或卸载后丢弃旧响应。 */
export function useOverlayBatch(serviceBase: string, appendLog: (line: string) => void) {
  const key = `imv.client_overlay.batch.v1:${serviceBase.trim().replace(/\/+$/, "")}`;
  const [batchJobs, setBatchJobs] = useState<BatchJob[]>([]);
  const [submittingBatch, setSubmittingBatch] = useState(false);
  const [batchError, setBatchError] = useState("");
  const jobs = useRef<BatchJob[]>([]);
  const requests = useRef<AbortController | null>(null);
  const refreshing = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    requests.current = controller;
    jobs.current = restoreJobs(key);
    setBatchJobs(jobs.current);
    setBatchError("");
    setSubmittingBatch(false);
    refreshing.current = false;
    return () => controller.abort();
  }, [key]);

  /** 首次发送前必须保存幂等键。后续保存失败仍保留内存进度，旧快照可安全重试。 */
  function save(rows: BatchJob[], beforeSubmit = false) {
    try {
      window.localStorage.setItem(key, JSON.stringify(rows));
    } catch {
      setBatchError(beforeSubmit ? "无法保存批量请求，请检查本地存储后重新提交。" : "批量进度未保存，请检查本地存储。");
      if (beforeSubmit) return false;
    }
    jobs.current = rows;
    setBatchJobs(rows);
    return true;
  }

  /** 始终从最近一次结果合并，避免不同请求同时完成时丢行。 */
  function update(requestId: string, patch: Partial<BatchJob>) {
    save(jobs.current.map((row) => row.requestId === requestId ? { ...row, ...patch } : row));
  }

  /** 以实际 POST 内容匹配，跳过已受理的行，只为新方案分配 UUID；最多同时发起三次提交。 */
  async function submitBatch(plans: Plan[]) {
    if (submittingBatch || !plans.length) return;
    setBatchError("");
    const signal = requests.current?.signal;
    if (!signal || signal.aborted) return;
    const byPayload = new Map(jobs.current.map((job) => [JSON.stringify(job.payload), job]));
    const pending: BatchJob[] = [];
    for (const { label, payload } of plans) {
      const signature = JSON.stringify(payload);
      const previous = byPayload.get(signature);
      if (previous?.taskId || previous?.status === "submitting") continue;
      const job: BatchJob = {
        label, payload, requestId: previous?.requestId ?? crypto.randomUUID(), taskId: null,
        status: "submitting", stage: "submitting", videoUrl: null, error: null,
      };
      byPayload.set(signature, job);
      pending.push(job);
    }
    if (!pending.length) {
      setBatchError("所选方案已受理，可在下方查看进度。重新制作前请先清除已结束的任务。");
      return;
    }
    if (!save([...byPayload.values()], true)) return;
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
          update(requestId, { taskId, status: "queued", stage: "queued" });
          appendLog(`${label} 已受理: ${taskId}`);
        } catch (error) {
          if (signal.aborted) return;
          const message = error instanceof Error ? error.message : String(error);
          update(requestId, { status: "error", stage: "待确认", error: message });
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
      await Promise.all(jobs.current.filter(active).map(async (row) => {
        try {
          const next = await getComposition(row.taskId!, signal, serviceBase);
          if (signal.aborted || next.taskId !== row.taskId) return;
          update(row.requestId, {
            status: next.status, stage: next.stage, videoUrl: next.result?.videoUrl ?? null,
            error: next.error ? `${next.error.code}: ${next.error.message}` : null,
          });
        } catch {
          // 断网时即使整轮无状态变化，下一轮仍由定时器触发。
        }
      }));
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

  /** 仅在用户显式清理时释放终态记录，未确认或仍在处理的请求继续保留。 */
  function clearFinished() {
    setBatchError("");
    save(jobs.current.filter((row) => !row.taskId || active(row)));
  }

  return { batchJobs, submittingBatch, batchError, submitBatch, refreshBatchJobs, clearFinished };
}
