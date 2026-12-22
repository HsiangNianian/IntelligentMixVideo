/** 本地镜头素材 SHA-256 指纹计算、本地摘要缓存、服务端秒传探测与去重并发上传。 */
import { checkClientMaterials, uploadClientMaterial } from "@/features/video_composition/api";

export const MAX_LOCAL_MATERIAL_BYTES = 200 * 1024 * 1024;
export const SUPPORTED_MATERIAL_ACCEPT =
  "video/mp4,video/quicktime,video/webm,video/x-matroska,image/jpeg,image/png,image/webp";

const ALLOWED_EXTS = new Set(["mp4", "mov", "webm", "mkv", "jpg", "jpeg", "png", "webp"]);
const HASH_CACHE_KEY = "imv.material_sha256_cache.v1";
const HASH_CACHE_LIMIT = 300;
const CHECK_BATCH_SIZE = 50;
const UPLOAD_CONCURRENCY = 2;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export interface UploadedLocalMaterial {
  filename: string;
  fileUrl: string;
  type: "video" | "image";
  sha256: string;
  reused: boolean;
}

export interface LocalMaterialUploadBatch {
  items: UploadedLocalMaterial[];
  urls: string[];
  stats: {
    total: number;
    reused: number;
    uploaded: number;
  };
}

/** 纯 TypeScript SHA-256 实现：在非安全 HTTP 上下文缺少 `crypto.subtle` 时兜底计算标准 64 位小写摘要。 */
export function sha256Pure(bytes: Uint8Array): string {
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

/** 优先使用原生 WebCrypto 计算 SHA-256，环境不可用时自动切换纯 TS 实现。 */
export async function sha256Buffer(buffer: ArrayBuffer): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  }
  return sha256Pure(new Uint8Array(buffer));
}

/** 读取本地文件元信息到 SHA-256 的持久化缓存，避免重复选同一本地视频时重读大文件。 */
function readHashCache(): Record<string, string> {
  try {
    const raw = localStorage.getItem(HASH_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, string>;
  } catch {
    return {};
  }
}

/** 写入有限容量的本地文件指纹缓存，存储受限时静默降级不影响上传。 */
function writeHashCache(cache: Record<string, string>): void {
  try {
    const entries = Object.entries(cache);
    const trimmed = entries.length > HASH_CACHE_LIMIT ? Object.fromEntries(entries.slice(entries.length - HASH_CACHE_LIMIT)) : cache;
    localStorage.setItem(HASH_CACHE_KEY, JSON.stringify(trimmed));
  } catch {
    // 隐私模式或存储配额不足时忽略本地缓存失败。
  }
}

/** 提取并校验受支持的素材扩展名，`.jpeg` 规范化为 `.jpg` 与服务端对象键保持一致。 */
export function resolveSupportedExt(filename: string): string {
  const parts = filename.trim().toLowerCase().split(".");
  const rawExt = parts.length > 1 ? parts[parts.length - 1] : "";
  if (!ALLOWED_EXTS.has(rawExt)) {
    throw new Error(`「${filename}」格式不受支持（仅支持 mp4/mov/webm/mkv/jpg/png/webp）`);
  }
  return rawExt === "jpeg" ? "jpg" : rawExt;
}

/** 计算本地文件 SHA-256；同文件名、大小与修改时间直接命中本地缓存。 */
export async function hashLocalFile(file: File): Promise<string> {
  const fingerprint = `${file.name}|${file.size}|${file.lastModified}`;
  const cache = readHashCache();
  const cached = cache[fingerprint];
  if (typeof cached === "string" && /^[0-9a-f]{64}$/.test(cached)) {
    return cached;
  }
  const digest = await sha256Buffer(await file.arrayBuffer());
  cache[fingerprint] = digest;
  writeHashCache(cache);
  return digest;
}

/** 将新获取的 ZOS 公网地址追加进素材组多行文本框，自动跳过组内已存在的相同链接。 */
export function mergeUniqueUrls(existingText: string, addedUrls: string[]): string {
  const existingLines = existingText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const seen = new Set(existingLines);
  const next = [...existingLines];
  for (const url of addedUrls) {
    const trimmed = url.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    next.push(trimmed);
  }
  return next.join("\n");
}

/** 批量处理本地视频/图片：先算 SHA-256 并向服务端秒传检查，仅对未命中项并发上传至 ZOS。 */
export async function uploadLocalMaterials(
  files: File[],
  serviceBase: string,
  onProgress?: (statusText: string) => void,
  signal?: AbortSignal,
): Promise<LocalMaterialUploadBatch> {
  if (files.length === 0) {
    return { items: [], urls: [], stats: { total: 0, reused: 0, uploaded: 0 } };
  }

  // 1. 校验体积与扩展名，计算 SHA-256 并在本批次内去重。
  const prepared: { file: File; ext: string; sha256: string; key: string }[] = [];
  const uniqueOrder: { file: File; ext: string; sha256: string; key: string }[] = [];
  const seenKey = new Set<string>();

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (file.size <= 0) throw new Error(`「${file.name}」为空文件`);
    if (file.size > MAX_LOCAL_MATERIAL_BYTES) {
      throw new Error(`「${file.name}」超过单个素材 200 MiB 上限`);
    }
    const ext = resolveSupportedExt(file.name);
    onProgress?.(`正在计算指纹 (${i + 1}/${files.length}): ${file.name}`);
    const sha256 = await hashLocalFile(file);
    const key = `${sha256}.${ext}`;
    const entry = { file, ext, sha256, key };
    prepared.push(entry);
    if (!seenKey.has(key)) {
      seenKey.add(key);
      uniqueOrder.push(entry);
    }
  }

  // 2. 分批调用服务端秒传检查（每批最多 50 条）。
  onProgress?.(`正在向 ZOS 秒传查重（${uniqueOrder.length} 个独立文件）...`);
  const resolvedByKey = new Map<string, UploadedLocalMaterial>();
  for (let offset = 0; offset < uniqueOrder.length; offset += CHECK_BATCH_SIZE) {
    const slice = uniqueOrder.slice(offset, offset + CHECK_BATCH_SIZE);
    const results = await checkClientMaterials(
      slice.map((item) => ({ sha256: item.sha256, size: item.file.size, ext: item.ext })),
      serviceBase,
      signal,
    );
    slice.forEach((entry, idx) => {
      const hit = results[idx];
      if (hit?.exists && hit.fileUrl) {
        resolvedByKey.set(entry.key, {
          filename: entry.file.name,
          fileUrl: hit.fileUrl,
          type: hit.type,
          sha256: entry.sha256,
          reused: true,
        });
      }
    });
  }

  // 3. 仅上传未命中的文件（并发上限 2，避免手机弱网阻塞）。
  const pending = uniqueOrder.filter((entry) => !resolvedByKey.has(entry.key));
  let uploadedCount = 0;
  let reusedCount = uniqueOrder.length - pending.length;
  let cursor = 0;

  async function worker() {
    while (cursor < pending.length) {
      const current = pending[cursor++];
      onProgress?.(`上传新素材 (${cursor}/${pending.length}): ${current.file.name}`);
      const uploaded = await uploadClientMaterial(
        current.file,
        current.file.name,
        current.sha256,
        serviceBase,
        signal,
      );
      if (uploaded.reused) reusedCount += 1;
      else uploadedCount += 1;
      resolvedByKey.set(current.key, {
        filename: current.file.name,
        fileUrl: uploaded.fileUrl,
        type: uploaded.type,
        sha256: uploaded.sha256,
        reused: uploaded.reused,
      });
    }
  }

  if (pending.length > 0) {
    await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, pending.length) }, () => worker()));
  }

  const items = uniqueOrder.map((entry) => resolvedByKey.get(entry.key)!);
  return {
    items,
    urls: items.map((item) => item.fileUrl),
    stats: {
      total: uniqueOrder.length,
      reused: reusedCount,
      uploaded: uploadedCount,
    },
  };
}
