/** 用 bun run test 检查内置样片的关键帧间隔，避免时间轴取缩略图时反复解码过长的视频区间。 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/** 内置样片是单轨、非分片 MP4。按 32 位 box 长度查找直接子项，跳过视频数据，不依赖外部解码器。 */
function childBox(parent: Buffer, type: string): Buffer {
  for (let start = 0; start + 8 <= parent.length;) {
    const size = parent.readUInt32BE(start);
    const end = start + size;
    if (size < 8 || end > parent.length) throw new Error(`无效的 MP4 box 长度 ${size}`);
    if (parent.toString("ascii", start + 4, start + 8) === type) return parent.subarray(start + 8, end);
    start = end;
  }
  throw new Error(`样片缺少 MP4 box ${type}`);
}

// 回归 #352：原样片前 250 帧只有一个关键帧。检查每段以及最后一个关键帧到片尾的距离。
test.each([1, 2, 3])("内置样片 %i 的关键帧间隔不超过 30 帧", (index) => {
  let table: Buffer = readFileSync(new URL(`../public/preview/sample-${index}.mp4`, import.meta.url));
  for (const type of ["moov", "trak", "mdia", "minf", "stbl"]) table = childBox(table, type);

  const frameCount = childBox(table, "stsz").readUInt32BE(8);
  expect(frameCount).toBe(300);
  // stss 从 1 开始记录关键帧序号，补上片尾的下一帧以统一计算末段长度。
  const sync = childBox(table, "stss");
  const frames = Array.from({ length: sync.readUInt32BE(4) }, (_, i) => sync.readUInt32BE(8 + 4 * i));
  expect(frames[0]).toBe(1);
  frames.push(frameCount + 1);
  for (let i = 1; i < frames.length; i++) expect(frames[i] - frames[i - 1]).toBeLessThanOrEqual(30);
});
