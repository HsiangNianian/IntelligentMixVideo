/** 端侧镜头排序算法与分镜时间轴解析：支持均衡轮换、连续三镜去重全组合、单镜锁定与自由分镜时长。 */

export interface ShotAsset {
  id: string;
  label: string;
  url: string;
  type: "video" | "image";
}

export interface ShotGroup<T = ShotAsset> {
  name: string;
  items: T[];
}

export interface ShotMatch {
  group: number;
  fixed?: number;
}

export interface StoryboardShot {
  id: string;
  text: string;
  seconds: string;
  match: ShotMatch;
}

export interface SubtitleCue {
  text: string;
  startSeconds: number;
  endSeconds: number;
}

export interface ShotPlanResult<T> {
  total: bigint;
  fullCount: bigint;
  at: (index: bigint) => T[];
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)(?:[?#].*)?$/i;
export const MAX_SHARED_PLANS = 2000;

/** 从多行公网直链文本解析镜头候选素材；按扩展名自动推断图片或视频类型。 */
export function parseAssetUrls(raw: string): ShotAsset[] {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^https?:\/\/\S+$/i.test(line));
  // 同组按完整直链去重，保留首次出现的位置与签名参数。
  return [...new Set(lines)].map((url, index) => {
    const clean = url.split(/[?#]/)[0];
    const tail = clean.split("/").filter(Boolean).pop() || `素材 ${index + 1}`;
    return {
      id: `${index}:${url}`,
      label: decodeURIComponentSafe(tail),
      url,
      type: IMAGE_EXT_RE.test(url) ? "image" : "video",
    };
  });
}

/** 解码 URL 末段文件名供界面展示，非法编码保留原样。 */
function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** 按用户输入的每镜口播与秒数（精度 0.1 秒，总长上限 600 秒）生成连续分镜字幕时间段。 */
export function buildSubtitleCues(
  shots: Pick<StoryboardShot, "text" | "seconds">[],
): { cues: SubtitleCue[]; shotDurations: number[]; totalSeconds: number; fullCopy: string } {
  if (shots.length === 0) {
    throw new Error("请至少保留一个分镜。");
  }
  const cues: SubtitleCue[] = [];
  const shotDurations: number[] = [];
  let cursorTicks = 0;
  for (let i = 0; i < shots.length; i += 1) {
    const parsed = Number(shots[i].seconds);
    const ticks = Math.round(parsed * 10);
    if (!Number.isFinite(parsed) || parsed < 0.1 || Math.abs(parsed * 10 - ticks) > 1e-6 || ticks < 1) {
      throw new Error(`第 ${i + 1} 镜时长须为不小于 0.1 的十分之一秒数。`);
    }
    // 无口播的镜头仍占用主轨时间，不能从过滤后的字幕反推切点。
    shotDurations.push(ticks / 10);
    const startSeconds = cursorTicks / 10;
    cursorTicks += ticks;
    const endSeconds = cursorTicks / 10;
    const text = shots[i].text.trim();
    if (text) {
      cues.push({ text, startSeconds, endSeconds });
    }
  }
  if (cursorTicks > 6000) {
    throw new Error("分镜总时长不能超过 600 秒。");
  }
  const fullCopy = cues.map((item) => item.text).join("\n");
  if (fullCopy.length > 20000) {
    throw new Error("分镜总口播字数不能超过 20000。");
  }
  return { cues, shotDurations, totalSeconds: cursorTicks / 10, fullCopy };
}

/** 按分组收集待选位置，先扣除锁定素材，同组同一方案内不重复；不展开整个组合空间。 */
export function planShots<T>(
  groups: ShotGroup<T>[],
  matches: ShotMatch[],
  mode: "balanced" | "all" | "manual" = "all",
): ShotPlanResult<T> {
  const balanced = mode === "balanced";
  const slots = new Map<number, { indices: number[]; pinned: Set<T> }>();
  const fixed: T[] = [];
  if (!matches.length) throw new Error("请至少添加一个镜头。");
  for (const [i, { group, fixed: index }] of matches.entries()) {
    const items = groups[group]?.items;
    if (!items?.length) throw new Error(`请为第 ${i + 1} 镜绑定包含可用素材的分组。`);
    const slot = slots.get(group) ?? { indices: [] as number[], pinned: new Set<T>() };
    slots.set(group, slot);
    if (index === undefined) {
      slot.indices.push(i);
    } else {
      if (!items[index] || slot.pinned.has(items[index])) {
        throw new Error(`第 ${i + 1} 镜锁定的素材不存在或重复。`);
      }
      slot.pinned.add(items[index]);
      fixed[i] = items[index];
    }
  }

  let total = 1n;
  let fullCount = 1n;
  const digits: { indices: number[]; pool: T[]; radix: bigint }[] = [];
  for (const [id, { indices, pinned }] of slots) {
    if (!indices.length) continue;
    const pool = groups[id].items.filter((item) => !pinned.has(item));
    if (pool.length < indices.length) {
      throw new Error(`「${groups[id].name}」可用素材不足，请补充素材或更换分组。`);
    }
    const radix = indices.reduce((n, _, j) => n * BigInt(pool.length - j), 1n);
    digits.push({ indices, pool, radix });
    const rounds = BigInt(Math.ceil(pool.length / indices.length));
    fullCount *= radix;
    if (rounds > total) total = rounds;
  }

  if (mode === "all" && matches.length > 3 && fullCount > 1n) {
    const choices: T[][] = matches.map((_, i) => (fixed[i] !== undefined ? [fixed[i]] : []));
    for (const { indices, pool } of digits) {
      for (const i of indices) choices[i] = pool;
    }
    return uniqueTriples(choices);
  }

  if (!balanced) total = fullCount;
  digits.reverse();
  // 分散模式以最大素材组作轮换基准，其余位按基准偏移，保持一一映射。
  digits.sort((a, b) => b.pool.length - a.pool.length);

  /** 按混合进制和轮换偏移取指定方案，不展开整张组合表。 */
  function at(index: bigint): T[] {
    if (index < 0n || index >= total) throw new Error("方案超出范围。");
    const result = fixed.slice();
    let offset = 0n;
    for (const [position, { indices, pool, radix }] of digits.entries()) {
      if (balanced) {
        indices.forEach((pos, j) => {
          result[pos] = pool[(Number(index) * indices.length + j) % pool.length];
        });
        continue;
      }
      let digit = (index + offset) % radix;
      if (!position) offset = digit;
      index /= radix;
      let block = radix;
      let remaining = pool.slice();
      if (indices.length > 1) {
        const size = BigInt(pool.length);
        const pivot = Number(digit % size);
        remaining = pool.slice(pivot).concat(pool.slice(0, pivot));
        digit /= size;
      }
      for (const pos of indices) {
        block /= BigInt(remaining.length);
        result[pos] = remaining.splice(Number(digit / block), 1)[0];
        digit %= block;
      }
    }
    return result;
  }

  return { total, fullCount, at };
}

/** 全组合的每个连续三镜窗口只出现一次，最小窗口容量即方案上限。 */
function uniqueTriples<T>(choices: T[][]): ShotPlanResult<T> {
  let limit = Infinity;
  for (let i = 0; i + 2 < choices.length; i += 1) {
    const win = choices.slice(i, i + 3);
    const count = win.reduce(
      (n, pool, j) => n * (pool.length - win.slice(0, j).filter((p) => p === pool).length),
      1,
    );
    limit = Math.min(limit, count);
  }
  const free = choices.filter((pool) => pool.length > 1);
  const base = free[0]?.length ?? 1;
  let build: (i: number) => T[];
  let count = limit;
  if (new Set(free).size !== free.length) {
    if (limit > MAX_SHARED_PLANS) {
      throw new Error(
        `共用素材组去重全组合规模过大（${limit.toLocaleString()} 套，上限 ${MAX_SHARED_PLANS} 套），请拆分为独立分组、锁定镜头或切换「均衡轮换」模式。`,
      );
    }
    const plans = sharedPlans(choices, limit);
    count = plans.length;
    build = (i) => plans[i];
  } else if (free.every((pool) => pool.length === base)) {
    const digits = limit <= base ? 1 : limit <= base ** 2 ? 2 : 3;
    build = (i) => {
      const sequence: number[] = [];
      return choices.map((pool) => {
        if (pool.length === 1) return pool[0];
        const pos = sequence.length;
        const value =
          pos < digits
            ? i + (pos ? Math.floor(i / base ** pos) : 0)
            : digits === 3
              ? sequence[pos - 3] + sequence[pos - 1] - sequence[pos - 2] + base
              : sequence[pos - digits];
        sequence.push(value % base);
        return pool[value % base];
      });
    };
  } else {
    build = (rank) =>
      choices.map((pool) => {
        const size = pool.length;
        const digit = rank % size;
        rank = digit * Math.floor(limit / size) + Math.min(digit, limit % size) + Math.floor(rank / size);
        return pool[digit];
      });
  }
  const total = BigInt(count);
  function at(index: bigint): T[] {
    if (index < 0n || index >= total) throw new Error("方案超出范围。");
    return build(Number(index));
  }
  return { total, fullCount: total, at };
}

/** 多个镜头共用同一素材组时，按前两镜分桶轮转并跳过同行已占用的素材。 */
function sharedPlans<T>(choices: T[][], limit: number): T[][] {
  const rows = Array.from({ length: limit }, (_, i) => ({ i, items: [] as T[] }));
  let active = rows;
  for (const [pos, pool] of choices.entries()) {
    const buckets = new Map<T | undefined, Map<T | undefined, typeof rows>>();
    for (const row of active) {
      const prev = row.items[pos - 1];
      const before = row.items[pos - 2];
      if (!buckets.has(prev)) buckets.set(prev, new Map());
      const pairs = buckets.get(prev)!;
      if (!pairs.has(before)) pairs.set(before, []);
      pairs.get(before)!.push(row);
    }
    for (const pairs of buckets.values()) {
      let next = pairs.values().next().value![0].i;
      for (const pair of pairs.values()) {
        const used = new Set<T>();
        for (const row of pair) {
          for (let t = 0; t < pool.length; t += 1) {
            const item = pool[next++ % pool.length];
            if ((pos >= 2 && used.has(item)) || row.items.includes(item)) continue;
            row.items.push(item);
            used.add(item);
            break;
          }
        }
      }
    }
    active = active.filter((row) => row.items.length === pos + 1);
  }
  return active.map((row) => row.items);
}
