/** 分镜方案比对与低重合分层随机抽样；不枚举全量组合表即可快速挑出差异最大的组合。 */
import type { ShotAsset, ShotPlanResult } from "./shotArrange";

/** 默认按资源 URL 识别跨组出现的同一素材。 */
function defaultKey(item: ShotAsset): string {
  return item.url;
}

/** 判断两条方案在每个镜头位置上是否使用了完全相同的素材。 */
export function samePlan<T>(a: T[], b: T[], keyOf: (item: T) => string): boolean {
  return a.length === b.length && a.every((item, index) => keyOf(item) === keyOf(b[index]));
}

/** 小池遍历、大池分层抽样：优先避开当前与已选方案，并最小化同一素材在批次中的重复出现次数。 */
export function randomPlan<T>(
  planner: ShotPlanResult<T>,
  current: T[],
  picked: T[][],
  keyOf: (item: T) => string = defaultKey as unknown as (item: T) => string,
): bigint {
  const usage = new Map<string, number>();
  for (const item of picked.flat()) {
    const key = keyOf(item);
    usage.set(key, (usage.get(key) ?? 0) + 1);
  }
  const count = Number(planner.total > 64n ? 64n : planner.total);
  let best = 0n;
  let score = Infinity;
  for (let i = 0; i < count; i += 1) {
    const fraction = BigInt(Math.floor(Math.random() * 1e9));
    const index = ((BigInt(i) * 1_000_000_000n + fraction) * planner.total) / (BigInt(count) * 1_000_000_000n);
    const plan = planner.at(index);
    const keys = plan.map(keyOf);
    const cost =
      Number(samePlan(plan, current, keyOf)) * 1e9 +
      Number(picked.some((existing) => samePlan(existing, plan, keyOf))) * 1e7 +
      (keys.length - new Set(keys).size) * 1e5 +
      keys.reduce((sum, key, j) => sum + (usage.get(key) ?? 0) + Number(current[j] !== undefined && keyOf(current[j]) === key), 0) +
      Math.random();
    if (cost < score) {
      score = cost;
      best = index;
    }
  }
  return best;
}
