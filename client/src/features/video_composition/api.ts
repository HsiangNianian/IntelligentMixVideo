/** 合成提交与查询使用当前客户端 IMS 凭据；后台 ASR、切片和素材匹配仍由服务端配置。 */
import { updateFetch as fetch } from "@/lib/update-guard";
import { readSettings } from "@/features/settings/api";
import { apiBase } from "@/lib/api-base";
import { diagnosticTask, diagnosticTaskState } from "@/lib/diagnostics";

export type CompositionMode = "standard" | "materials_voice" | "materials_silent";
export type CompositionTask = {
  taskId: string;
  status: "queued" | "processing" | "succeeded" | "failed";
  stage: string;
  result: { videoUrl: string; durationSeconds: number } | null;
  error: { code: string; message: string; stage: string } | null;
  createdAt: string;
  updatedAt: string;
};

/** 凭据只放请求头，不进入合成输入记录；每次操作读取最新保存值，失败不重试写入。 */
async function request<T>(path: string, body?: Record<string, unknown>, signal?: AbortSignal, base = apiBase()): Promise<T> {
  return diagnosticTask("前端合成", `${body ? "POST" : "GET"} /video-compositions${path}`, async (trace) => {
    const config = (await readSettings()).ims;
    const response = await trace.run(() => fetch(`${base}/api/v1/video-compositions${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(config ? { "X-IMS-Config": encodeURIComponent(JSON.stringify(config)) } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
    }));
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      const detail = typeof error?.detail === "string" ? error.detail : typeof error?.message === "string" ? error.message : "视频合成请求失败";
      throw Object.assign(new Error(`${detail}（${response.status}）`), { status: response.status });
    }
    const result = await response.json();
    if (typeof result?.data === "string" && body)
      trace.run(() => diagnosticTaskState("合成", result.data, "queued", { service: base }));
    else if (typeof result?.taskId === "string")
      trace.run(() => diagnosticTaskState("合成", result.taskId, result.status, { service: base, stage: result.stage, code: result.error?.code }));
    return result;
  });
}

/** 提交现有合成协议，返回创建接口 data 中的任务标识。 */
export async function createComposition(payload: Record<string, unknown>, base?: string, signal?: AbortSignal): Promise<string> {
  const { data } = await request<{ data: string }>("", payload, signal, base);
  return data;
}

/** 新成片查询返回 ZOS 地址；仍附带 IMS 凭据供历史任务刷新临时地址。 */
export function getComposition(taskId: string, signal?: AbortSignal, base?: string) {
  return request<CompositionTask>(`/${encodeURIComponent(taskId)}`, undefined, signal, base);
}

export type UploadedOverlayResult = {
  overlayUrl: string;
  duration: number;
  width: number;
  height: number;
  fps: number;
  frames: number;
  bytes: number;
  sha256?: string;
  reused?: boolean;
};

/** 固定内容由服务端读取；同一提交的手动重试沿用 requestId，不自动重发。 */
export async function createPlayground(mode: CompositionMode, styleId: string, base?: string, requestId?: string): Promise<string> {
  const result = await request<{ data: string }>("/playground", { mode, styleId, ...(requestId ? { requestId } : {}) }, undefined, base);
  if (typeof result?.data !== "string" || !result.data) throw new Error("操练场响应缺少任务 ID，请重试提交");
  return result.data;
}

/** 直传端侧渲染的透明 WebM 到服务端无损重封装并发布至 ZOS，返回可复用的公开 overlayUrl。 */
export async function uploadClientOverlay(
  blob: Blob,
  filename: string,
  base = apiBase(),
  signal?: AbortSignal,
): Promise<UploadedOverlayResult> {
  return diagnosticTask("前端合成", "POST /video-compositions/overlays", async (trace) => {
    const form = new FormData();
    form.append("file", blob, filename);
    const response = await trace.run(() =>
      fetch(`${base}/api/v1/video-compositions/overlays`, {
        method: "POST",
        body: form,
        signal,
      }),
    );
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      const detail = typeof error?.detail === "string" ? error.detail : typeof error?.message === "string" ? error.message : "透明叠加视频上传失败";
      throw Object.assign(new Error(`${detail}（${response.status}）`), { status: response.status });
    }
    return (await response.json()) as UploadedOverlayResult;
  });
}
