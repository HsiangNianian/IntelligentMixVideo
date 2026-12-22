/** 模板时间轴与端侧叠加共用秒数转帧规则，与服务端 template.timing.to_frames 一致。 */

/** 就近取整，恰好半帧时进位。抵消 2.05 × 30 略小于 61.5 这类浮点误差。 */
export function toFrames(seconds: number, fps: number): number {
  return Math.round(seconds * fps + 1e-8);
}
