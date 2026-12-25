/** 数字人预览几何、蒙版时段、抠像与基础播放器回归；bun run test，不访问云服务。 */
import { expect, mock, test } from "bun:test";
import { createRef } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { defaultAvatarEffects } from "@/features/templates/avatarEffects";
import { previewHeadCircle } from "@/features/templates/avatarPreview";
import { BasicVideoPreview } from "@/features/templates/BasicVideoPreview";
import { newDraft, type Draft } from "@/features/templates/model";
import type { PlaybackHandle } from "@/features/templates/previewClock";
import { CIRCLE_AVATAR_OBJECT_ID, defaultSplitScreen } from "@/features/templates/splitScreen";
import { PreviewTimeline } from "@/features/templates/PreviewTimeline";
import { buildPreviewRows, buildTimeline } from "@/features/templates/timeline";
import { previewContext, resolveTemplate } from "@/features/templates/tracks";
import { sampleMedia } from "./fixtures";
import { watchMattingModel } from "@/features/templates/sdk";

// 模型下载失败需明确降级；普通媒体请求不受影响，卸载恢复原请求函数。
test("模型 HTTP 错误和断网直接报告，其他资源不误报，卸载恢复原 fetch", async () => {
  const fetch = mock(async () => new Response("unavailable", { status: 503 }));
  const view = Object.assign(new EventTarget(), { fetch, document: new EventTarget() }) as unknown as Window & typeof globalThis;
  const originalFetch = view.fetch;
  const failure = mock();
  const stop = watchMattingModel(view, failure, mock());
  const model = "https://g.alicdn.com/sdk/wasm/starry/model/v_tfmodel/model.json";
  await view.fetch("https://example.test/video.mp4");
  expect(failure).not.toHaveBeenCalled();
  expect((await view.fetch(model)).status).toBe(503);
  expect(failure).toHaveBeenCalledTimes(1);
  const offline = new TypeError("Failed to fetch");
  fetch.mockRejectedValueOnce(offline);
  await expect(view.fetch(model)).rejects.toBe(offline);
  expect(failure).toHaveBeenLastCalledWith(offline);
  stop();
  expect(view.fetch).toBe(originalFetch);
});

// 全局拒绝须有明确抠像来源，脚本加载失败仍按资源 URL 捕获；卸载后不再回调。
test("抠像监听区分无关拒绝、TensorFlow 运行错误及脚本加载失败", () => {
  const view = Object.assign(new EventTarget(), { fetch: mock(), document: new EventTarget() }) as unknown as Window & typeof globalThis;
  const failure = mock(), stop = watchMattingModel(view, failure, mock());
  for (const reason of [new TypeError("Failed to fetch"), new Error("font unavailable"), "analytics failed"])
    view.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason }));
  expect(failure).not.toHaveBeenCalled();
  const runtime = new Error("TensorFlow runtime failed");
  runtime.stack = "at segment (https://g.alicdn.com/sdk/wasm/starry/tensorflow/tensorflowLoader.js:1:2)";
  view.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: runtime }));
  expect(failure).toHaveBeenLastCalledWith(runtime);
  const script = document.createElement("script");
  script.src = "https://g.alicdn.com/sdk/wasm/starry/tensorflow/tensorflowLoader.js";
  const event = new Event("error");
  Object.defineProperty(event, "target", { value: script });
  view.dispatchEvent(event);
  expect(failure).toHaveBeenCalledTimes(2);
  expect(failure.mock.calls[1][0].message).toBe("抠像脚本加载失败");
  stop();
  view.dispatchEvent(event);
  view.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: runtime }));
  expect(failure).toHaveBeenCalledTimes(2);
});

// 固定示意头部基准按源短边计算，越界圆心仍保持完整圆形。
test("示意直径固定为短边 25%，留量改变半径，源百分比圆心受边缘约束", () => {
  const source = { width: 1080, height: 1920 };
  expect(previewHeadCircle(source, 1.6, { x: 30, y: 20 })).toEqual({ x: 324, y: 384, radius: 216 });
  expect(previewHeadCircle(source, 3, { x: 0, y: 100 })).toEqual({ x: 405, y: 1515, radius: 405 });
  expect(previewHeadCircle({ width: 1920, height: 1080 }, 1)).toEqual({ x: 960, y: 540, radius: 135 });
});

// 手动取景和留量只改变源裁剪，不改变成片头像窗口或修改草稿。
test("圆形取景只改变 SDK 裁剪与蒙版，留量变化不放大头像摆放窗口", () => {
  const draft: Draft = { ...newDraft(), split_screen: { ...defaultSplitScreen(), enabled: true, layout: "circle" }, avatar_effects: { ...defaultAvatarEffects(), feather: 0.2, removeBackground: true } };
  const before = JSON.stringify(draft);
  const resolved = resolveTemplate(draft, previewContext(sampleMedia));
  const first = buildTimeline(draft, [], sampleMedia, resolved, undefined, 0, { x: 30, y: 40 }).VideoTracks[1].VideoTrackClips[0];
  const next = buildTimeline({ ...draft, avatar_effects: { ...draft.avatar_effects!, circleScale: 3 } }, [], sampleMedia, resolved, undefined, 0, { x: 70, y: 60 }).VideoTracks[1].VideoTrackClips[0];
  expect([first.X, first.Y, first.Width, first.Height]).toEqual([next.X, next.Y, next.Width, next.Height]);
  expect(first.Effects.find((effect) => effect.Type === "Crop")).not.toEqual(next.Effects.find((effect) => effect.Type === "Crop"));
  expect(first.Effects.some((effect) => effect.Type === "AI_RealMatting")).toBe(false);
  const mask = new URL(first.MaskVideoURL!);
  expect(mask.searchParams.get("x")).toBe("0.3");
  expect(mask.searchParams.get("feather")).toBe("0.2");
  expect([...mask.searchParams.keys()].sort()).toEqual(["feather", "height", "radius", "seconds", "width", "x", "y"]);
  expect(JSON.stringify(draft)).toBe(before);
});

// 开场结束沿用素材绝对进度，双语字幕切回同屏位置，抠像仅作用于数字人。
test("开场不补时，结束后保持原素材源进度，中英字幕切回各自同屏位置", () => {
  const draft: Draft = { ...newDraft(), split_screen: { ...defaultSplitScreen(), enabled: true }, avatar_effects: { ...defaultAvatarEffects(), openingEnabled: true, openingDuration: 2.01, removeBackground: true } };
  const subtitle = draft.tracks.find((track) => track.target === "subtitle")!;
  draft.tracks.push({ ...subtitle, id: "subtitle-en", language: "en" });
  const resolved = resolveTemplate(draft, previewContext(sampleMedia));
  const timeline = buildTimeline(draft, [], sampleMedia, resolved);
  expect(timeline.openingTracks).toHaveLength(2);
  expect(timeline.openingTracks[0].VideoTrackClips[0].TimelineOut).toBe(2);
  expect(timeline.duration).toBe(resolved.duration);
  for (const row of timeline.VideoTracks) for (const clip of row.VideoTrackClips.filter((clip) => clip.Type === "Video")) {
    expect(clip.TimelineIn).toBeGreaterThanOrEqual(2);
    if (clip.TimelineIn === 2) expect(clip.In).toBe(2);
  }
  const subtitles = timeline.SubtitleTracks.slice(1);
  expect(subtitles.map((track) => track.SubtitleTrackClips.map((clip) => [clip.TimelineIn, clip.Y]))).toEqual([
    [[0, subtitle.editor.subtitleY / 100], [2, 0.62]], [[0, subtitle.editor.subtitleY / 100], [2, 0.655]],
  ]);
  expect(timeline.VideoTracks.flatMap((row) => row.VideoTrackClips).filter((clip) => clip.Effects.some((effect) => effect.Type === "AI_RealMatting")).every((clip) => clip.MediaURL === sampleMedia[0].url && !clip.MaskVideoURL)).toBe(true);
});

// SDK 降级后的基础播放器沿用同一圆形与时间规则，调参后回零暂停。
test("基础预览切换开场和头像且保留绝对源时间，取景修改回零", () => {
  const ref = createRef<PlaybackHandle>();
  const layout = { ...defaultSplitScreen(), enabled: true, layout: "circle" as const };
  const effects = { ...defaultAvatarEffects(), openingEnabled: true, openingDuration: 2, feather: 0.2 };
  const props = { ref, media: sampleMedia, resolved: resolveTemplate({ ...newDraft(), avatar_effects: effects, split_screen: layout }, previewContext(sampleMedia)), order: [0, 1, 2], layout, avatarEffects: effects,
    onTime() {}, onReady() {}, onError() {}, onPlayingChange() {}, onEnd() {} };
  const view = render(<BasicVideoPreview {...props} previewCenter={{ x: 30, y: 40 }} />);
  const opening = screen.getByTestId("circle-opening-preview");
  expect(opening.style.display).toBe("");
  act(() => ref.current!.seek(2.5));
  expect(opening.style.display).toBe("none");
  expect(screen.getByLabelText<HTMLVideoElement>("数字人同屏预览").currentTime).toBe(2.5);
  expect(screen.getByLabelText<HTMLVideoElement>("素材同屏预览").currentTime).toBe(2.5);
  const style = screen.getByLabelText<HTMLVideoElement>("数字人同屏预览").style;
  expect(style.maskImage).toContain("60%");
  expect(style.left).not.toBe("");
  view.rerender(<BasicVideoPreview {...props} previewCenter={{ x: 70, y: 60 }} />);
  expect(opening.style.display).toBe("");
  expect(screen.getByLabelText<HTMLVideoElement>("圆形蒙版预览").currentTime).toBe(0);
});


// 限制头像时段时，素材照常播放。两个互相独立的圆形效果共存时，只有黑底蒙版会遮挡素材。
test("头像和自选色描边按帧显隐，回拖、跨素材和黑底蒙版内外共用时间", () => {
  const layout = { ...defaultSplitScreen(), enabled: true, layout: "circle" as const,
    circleAvatar: { start: 8.51, duration: 4, borderWidth: 9, borderColor: "#20ad67" } };
  const effects = { ...defaultAvatarEffects(), openingEnabled: true, openingStart: 9.5, openingDuration: 1 };
  const draft = { ...newDraft(), split_screen: layout, avatar_effects: effects };
  const resolved = resolveTemplate(draft, previewContext(sampleMedia));
  const timeline = buildTimeline(draft, [], sampleMedia, resolved);
  const [materials, avatars, rings] = timeline.VideoTracks;
  expect(materials.VideoTrackClips.map((clip) => [clip.TimelineIn, clip.TimelineOut])).toEqual([[0, 10], [10, 20], [20, 30]]);
  expect(avatars.VideoTrackClips.map((clip) => [clip.TimelineIn, clip.TimelineOut, clip.In])).toEqual([[8.5, 9.5, 8.5], [10.5, 12.5, 0.5]]);
  expect(rings.VideoTrackClips.map((clip) => [clip.TimelineIn, clip.TimelineOut])).toEqual([[8.5, 9.5], [10.5, 12.5]]);
  expect(decodeURIComponent(rings.VideoTrackClips[0].MediaURL)).toContain('fill="#20ad67"');
  const actions = buildPreviewRows(timeline).find((row) => row.id === CIRCLE_AVATAR_OBJECT_ID)!.actions;
  expect(actions.map(({ start, end }) => [start, end])).toEqual([[8.5, 9.5], [10.5, 12.5]]);
  expect(actions.every(({ id, targetId }) => id.startsWith("layout:") && targetId === CIRCLE_AVATAR_OBJECT_ID)).toBe(true);
  expect(timeline.SubtitleTracks[1].SubtitleTrackClips.map(({ TimelineIn, Y }) => [TimelineIn, Y]))
    .toEqual([[0, 0.82], [8.5, 0.62], [9.5, 0.82], [10.5, 0.62], [12.5, 0.82]]);
  const ref = createRef<PlaybackHandle>();
  render(<BasicVideoPreview ref={ref} media={sampleMedia} resolved={resolved} order={[0, 1, 2]} layout={layout} avatarEffects={effects}
    onTime={() => {}} onReady={() => {}} onError={() => {}} onPlayingChange={() => {}} onEnd={() => {}} />);
  const avatar = screen.getByLabelText("数字人同屏预览").parentElement!;
  expect(avatar.style.display).toBe("none");
  expect(avatar.querySelector("img")!.getAttribute("src")).toBe(rings.VideoTrackClips[0].MediaURL);
  for (const [time, shown] of [[8.5, true], [9.5, false], [10.5, true], [12.5, false], [9, true]] as const) {
    act(() => ref.current!.seek(time));
    expect(avatar.style.display).toBe(shown ? "" : "none");
  }
});

test("头像留空持续到片尾，零描边不生成装饰，越过片尾只保留素材", () => {
  const circleAvatar = { start: 28, borderWidth: 0, borderColor: "#123456" };
  const draft = { ...newDraft(), split_screen: { ...defaultSplitScreen(), enabled: true, layout: "circle" as const, circleAvatar } };
  const visible = buildTimeline(draft, [], sampleMedia, resolveTemplate(draft, previewContext(sampleMedia)));
  expect(visible.VideoTracks).toHaveLength(2);
  expect(visible.VideoTracks[1].VideoTrackClips[0]).toMatchObject({ TimelineIn: 28, TimelineOut: 30, In: 8 });
  circleAvatar.start = 30;
  const hidden = buildTimeline(draft, [], sampleMedia, resolveTemplate(draft, previewContext(sampleMedia)));
  expect(hidden.VideoTracks).toHaveLength(1);
  expect(hidden.VideoTracks[0].VideoTrackClips).toHaveLength(3);
  expect(buildPreviewRows(hidden).some((row) => row.id === CIRCLE_AVATAR_OBJECT_ID)).toBe(false);
});

// 片中蒙版跨过素材切点，只遮住指定区间。数字人按源时钟循环，字幕在边界切换位置。
test("圆形蒙版跨镜头时预览和时间轴共用区间，基础预览回拖也恢复对应画面", () => {
  const effects = { ...defaultAvatarEffects(), openingEnabled: true, openingStart: 9.51, openingDuration: 2 };
  const layout = { ...defaultSplitScreen(), enabled: true };
  const draft = { ...newDraft(), split_screen: layout, avatar_effects: effects };
  const resolved = resolveTemplate(draft, previewContext(sampleMedia));
  const timeline = buildTimeline(draft, [], sampleMedia, resolved);
  expect(buildPreviewRows(timeline).find((row) => row.id === "avatar-mask")?.actions[0]).toMatchObject({ start: 9.5, end: 11.5 });
  expect(timeline.openingTracks[0].VideoTrackClips[0]).toMatchObject({ TimelineIn: 9.5, TimelineOut: 11.5, Duration: 2 });
  expect(timeline.openingTracks[1].VideoTrackClips.map(({ In, Out, TimelineIn, TimelineOut }) => [In, Out, TimelineIn, TimelineOut]))
    .toEqual([[9.5, 10, 9.5, 10], [0, 1.5, 10, 11.5]]);
  expect(timeline.VideoTracks[1].VideoTrackClips.map(({ In, TimelineIn, TimelineOut }) => [In, TimelineIn, TimelineOut]))
    .toEqual([[0, 0, 9.5], [1.5, 11.5, 20], [0, 20, 30]]);
  expect(timeline.SubtitleTracks[1].SubtitleTrackClips.map(({ TimelineIn, TimelineOut, Y }) => [TimelineIn, TimelineOut, Y]))
    .toEqual([[0, 9.5, 0.62], [9.5, 11.5, draft.tracks[1].editor.subtitleY / 100], [11.5, 30, 0.62]]);

  const ref = createRef<PlaybackHandle>();
  render(<BasicVideoPreview ref={ref} media={sampleMedia} resolved={resolved} order={[0, 1, 2]} layout={layout} avatarEffects={effects}
    onTime={() => {}} onReady={() => {}} onError={() => {}} onPlayingChange={() => {}} onEnd={() => {}} />);
  const overlay = screen.getByTestId("circle-opening-preview");
  expect(overlay.style.display).toBe("none");
  for (const [time, shown] of [[9.5, true], [11.5, false], [10.5, true], [9, false]] as const) {
    act(() => ref.current!.seek(time));
    expect(overlay.style.display).toBe(shown ? "" : "none");
    if (shown) expect(screen.getByLabelText<HTMLVideoElement>("圆形蒙版预览").currentTime).toBe(time % 10);
  }
});

// 保留开场默认效果，片尾截短，越界或仅开启头像时不产生蒙版轨道。
test("圆形蒙版轨道可选中，截尾和跳过只影响当前预览", () => {
  const draft: Draft = { ...newDraft(), avatar_effects: { ...defaultAvatarEffects(), openingEnabled: true, openingDuration: 2.01 } };
  const resolved = resolveTemplate(draft, previewContext(sampleMedia));
  const rows = buildPreviewRows(buildTimeline(draft, [], sampleMedia, resolved));
  expect(rows.find((row) => row.id === "avatar-mask")?.actions[0]).toMatchObject({ targetId: "avatar-mask", label: "圆形蒙版", start: 0, end: 2, movable: false, flexible: false });
  expect(rows.findIndex((row) => row.id === "avatar-mask")).toBeLessThan(rows.findIndex((row) => row.actions[0]?.effectId === "video"));
  const select = mock();
  render(<PreviewTimeline ref={null} rows={rows} disabled={false} time={0} duration={resolved.duration} onSeek={() => {}} onSelect={select} />);
  fireEvent.click(screen.getByRole("button", { name: "编辑圆形蒙版" }));
  expect(select).toHaveBeenCalledWith("avatar-mask");
  const rebuild = () => buildTimeline(draft, [], sampleMedia, resolveTemplate(draft, previewContext(sampleMedia)));
  draft.avatar_effects!.openingStart = 29;
  expect(buildPreviewRows(rebuild()).find((row) => row.id === "avatar-mask")?.actions[0]).toMatchObject({ start: 29, end: 30 });
  expect(draft.avatar_effects!.openingDuration).toBe(2.01);
  draft.avatar_effects!.openingStart = 30;
  expect(rebuild().openingTracks).toHaveLength(0);
  expect(buildPreviewRows(rebuild()).some((row) => row.id === "avatar-mask")).toBe(false);
  draft.avatar_effects!.openingStart = 0;
  draft.avatar_effects!.openingEnabled = false;
  draft.split_screen = { ...defaultSplitScreen(), enabled: true, layout: "circle" };
  expect(buildPreviewRows(rebuild()).some((row) => row.id === "avatar-mask")).toBe(false);
});
