/** 端侧透明叠加配置与提交行为测试：验证渲染、分镜排片与幂等重试、本地素材查重和部分失败恢复；执行 bun run test client-overlay.test.tsx。 */
import { expect, spyOn, test } from "bun:test";
import * as webRenderer from "@remotion/web-renderer";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  BITRATE_PRESETS,
  DEFAULT_OVERLAY_BITRATE,
  OUTPUT_FORMATS,
  buildOverlayCompositionPayload,
  buildWebRenderOptions,
} from "@/features/client_overlay/overlayConfig";
import {
  SANDBOX_CSP,
  applyRequestedText,
  buildTrackSandboxHtml,
  loadCloudTemplateBundle,
  mergeValues,
  parsePreviewBundle,
  resolveTrackCueFrame,
  resolveTrackFrame,
  selectActiveRemotionTracks,
  type LoadedCloudTrack,
} from "@/features/client_overlay/cloudSpriteLoader";
import { loadOverlayState, saveOverlayState } from "@/features/client_overlay/overlayState";
import {
  mergeUniqueUrls,
  sha256Buffer,
  sha256Pure,
  uploadLocalMaterials,
} from "@/features/client_overlay/materialUploader";
import { MAX_SHARED_PLANS, buildSubtitleCues, parseAssetUrls, planShots } from "@/features/client_overlay/shotArrange";
import { randomPlan, samePlan } from "@/features/client_overlay/shotPlans";
import { resolveBatchScope } from "@/features/client_overlay/useOverlayBatch";
import { ClientOverlayWorkspace, mergeTaskStatus } from "@/features/client_overlay/ClientOverlayWorkspace";
import { createComposition, synthesizeQwenTts, uploadClientOverlay } from "@/features/video_composition/api";
import { isClientOverlayEnabled } from "@/components/studio/Rail";
import HomePage from "@/pages/HomePage";
import { fetchMock } from "./setup";
import { jsonListResponse, savedTemplate } from "./fixtures";

// 场景：端侧透明叠加默认使用 VP9+Alpha WebM、3 Mbps 精确数值码率与 arraybuffer 内存输出，避免 Android OPFS 命名限制。
test("端侧渲染参数默认启用 3 Mbps VP9+Alpha 与 arraybuffer 输出", () => {
  expect(DEFAULT_OVERLAY_BITRATE).toBe(3_000_000);
  expect(BITRATE_PRESETS.map((item) => item.bps)).toEqual([1_500_000, 3_000_000, 5_000_000]);

  const vp9 = OUTPUT_FORMATS[0];
  const options = buildWebRenderOptions({
    format: vp9,
    width: 1080,
    height: 1920,
    bitrateBps: DEFAULT_OVERLAY_BITRATE,
    hardwareAcceleration: "no-preference",
  });
  expect(options).toEqual({
    container: "webm",
    videoCodec: "vp9",
    transparent: true,
    width: 1080,
    height: 1920,
    muted: true,
    videoBitrate: 3_000_000,
    hardwareAcceleration: "no-preference",
    outputTarget: "arraybuffer",
  });
});

// 场景：overlayUrl 合成请求构造校验必填公网地址与正数时长，并输出与后端契约一致的 JSON 字段。
test("overlayUrl 合成请求体构造与参数校验", () => {
  const payload = buildOverlayCompositionPayload({
    styleId: "7da2b671-cbfd-4ecb-bfd5-129bb3eec393",
    overlayUrl: "https://oss.joyfile.net/imv/video_composition/test/overlay.webm",
    materialUrl: "https://oss.joyfile.net/imv/video_composition/test/bg.mp4",
    materialType: "video",
    durationSeconds: 5,
    title: "美食推荐",
  });
  expect(payload).toEqual({
    styleId: "7da2b671-cbfd-4ecb-bfd5-129bb3eec393",
    overlayUrl: "https://oss.joyfile.net/imv/video_composition/test/overlay.webm",
    title: "美食推荐",
    materials: [{ fileUrl: "https://oss.joyfile.net/imv/video_composition/test/bg.mp4", type: "video" }],
    processRules: { videoDuration: 5 },
    packRules: { backgroundMusic: { audioSwitch: false } },
  });

  expect(() =>
    buildOverlayCompositionPayload({
      styleId: "",
      overlayUrl: "https://oss.joyfile.net/a.webm",
      materialUrl: "https://oss.joyfile.net/b.mp4",
      materialType: "video",
      durationSeconds: 5,
    }),
  ).toThrow(/styleId/);

  expect(() =>
    buildOverlayCompositionPayload({
      styleId: "7da2b671-cbfd-4ecb-bfd5-129bb3eec393",
      overlayUrl: "not-a-url",
      materialUrl: "https://oss.joyfile.net/b.mp4",
      materialType: "video",
      durationSeconds: 5,
    }),
  ).toThrow(/overlayUrl/);
});

// 场景：createComposition 支持指定服务地址提交 overlayUrl，并返回创建接口的 taskId。
test("createComposition 携带 overlayUrl 提交至指定服务端地址", async () => {
  const calls: { url: string; body: string }[] = [];
  fetchMock.mockImplementation((async (url, init) => {
    calls.push({ url: String(url), body: String(init?.body ?? "") });
    return Response.json({ code: 200, message: "操作成功", data: "11111111-1111-4111-8111-111111111111" });
  }) as typeof fetch);

  const payload = buildOverlayCompositionPayload({
    styleId: "7da2b671-cbfd-4ecb-bfd5-129bb3eec393",
    overlayUrl: "https://oss.joyfile.net/imv/video_composition/test/overlay.webm",
    materialUrl: "https://oss.joyfile.net/imv/video_composition/test/bg.mp4",
    materialType: "video",
    durationSeconds: 5,
  });
  const taskId = await createComposition(payload, "https://api.example.com");
  expect(taskId).toBe("11111111-1111-4111-8111-111111111111");
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe("https://api.example.com/api/v1/video-compositions");
  expect(JSON.parse(calls[0].body)).toEqual(payload);
});

// 场景：仅 Debug 模式（IMV_DEBUG=true）显示「端侧叠加」入口，普通桌面端与移动端正式版均隐藏。
test("端侧叠加入口仅在 Debug 模式显示，非 Debug 模式隐藏", async () => {
  expect(isClientOverlayEnabled(undefined)).toBe(false);
  expect(isClientOverlayEnabled("")).toBe(false);
  expect(isClientOverlayEnabled("false")).toBe(false);
  expect(isClientOverlayEnabled("1")).toBe(false);
  expect(isClientOverlayEnabled("true")).toBe(true);

  fetchMock.mockImplementation((async (url) => {
    if (String(url).endsWith("/template")) return jsonListResponse([savedTemplate()]);
    return Response.json({});
  }) as typeof fetch);

  const { unmount } = render(<HomePage showOverlay={false} />);
  expect(screen.queryByRole("button", { name: "端侧叠加" })).toBeNull();
  unmount();

  render(<HomePage showOverlay={true} />);
  fireEvent.click(screen.getByRole("button", { name: "端侧叠加" }));
  await waitFor(() => expect(screen.getByText("端侧透明叠加与云端协同合成")).toBeTruthy());
  expect(screen.getByRole("button", { name: "3 Mbps (推荐·高清描边)" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "提交云端 IMS 叠加" })).toBeTruthy();
});

// 场景：预览包解析绝不在宿主页面执行恶意脚本，沙箱 HTML 强制无同源 CSP 且忽略跨源字体拉取。
test("预览包解析不执行脚本且沙箱文档强制隔离 CSP 与同源字体校验", async () => {
  const markerKey = "__imv_untrusted_bundle_executed__";
  const fakePreviewHtml = [
    '<!doctype html><html><body><div id="root"></div>',
    '<script type="application/json" id="imv-preview-host">{"config":{"fontFamily":"TestFont","text":"你好"}}</script>',
    '<script type="application/json" id="imv-preview-fonts">[{"family":"TestFont","weight":"400","url":"https://evil.example.com/font.woff2"}]</script>',
    `<script>/* imv-preview-protocol 3 */ (() => { globalThis.${markerKey} = true; var init={composition:{width:1080,height:1920,fps:30,duration_in_frames:90}}; function App(){ return (0,j.jsx)(P,{ref:r,component:C,inputProps:{}}); } function mount(){ (0,d.createRoot)(document.getElementById("root")).render((0,j.jsx)(App,{})); } mount(); })();</script>`,
    "</body></html>",
  ].join("");

  const parsed = parsePreviewBundle(fakePreviewHtml);
  expect((globalThis as Record<string, unknown>)[markerKey]).toBeUndefined();
  expect(parsed.composition).toEqual({ width: 1080, height: 1920, fps: 30, duration_in_frames: 90 });

  const requestedUrls: string[] = [];
  fetchMock.mockImplementation((async (url) => {
    const href = String(url);
    requestedUrls.push(href);
    if (href.endsWith("/template/tpl-1")) {
      return Response.json({
        template: {
          name: "测试模板",
          tracks: {
            tracks: [{ id: "t1", target: "remotion", spriteId: "sp-1", start: 0, duration: 5 }],
          },
        },
      });
    }
    if (href.endsWith("/api/sprites/sp-1/preview")) {
      return new Response(fakePreviewHtml, { status: 200, headers: { "content-type": "text/html" } });
    }
    throw new Error(`unexpected fetch: ${href}`);
  }) as typeof fetch);

  const logs: string[] = [];
  const bundle = await loadCloudTemplateBundle("https://api.example.com", "tpl-1", (line) => logs.push(line));
  expect((globalThis as Record<string, unknown>)[markerKey]).toBeUndefined();
  expect(requestedUrls).not.toContain("https://evil.example.com/font.woff2");
  expect(logs.some((line) => line.includes("已忽略跨源字体地址"))).toBe(true);

  const html = buildTrackSandboxHtml(bundle.tracks[0], "chan-1", 150, true);
  expect(html).toContain(`content="${SANDBOX_CSP}"`);
  expect(html).toContain("connect-src 'none'");
  expect(html).not.toContain("allow-same-origin");
});

// 场景：mergeValues 正确解码 stringListValue 与 numberListValue 数组覆盖参数。
test("mergeValues 支持 stringListValue 和 numberListValue 数组覆盖", () => {
  const merged = mergeValues(
    { keywords: ["旧词"], colors: ["#000"], steps: [1], title: "默认" },
    [
      { key: "keywords", stringListValue: { values: ["新品", "优惠"] } },
      { key: "colors", stringListValue: ["#ff0000", "#00ff00"] },
      { key: "steps", numberListValue: { values: [0, 30] } },
      { key: "title", stringValue: "新标题" },
    ],
  );
  expect(merged).toEqual({
    keywords: ["新品", "优惠"],
    colors: ["#ff0000", "#00ff00"],
    steps: [0, 30],
    title: "新标题",
  });
});

// 场景：applyRequestedText 将请求标题与字幕替换到对应 textTarget 的 Sprite 参数副本中并清理示例关键词。
test("applyRequestedText 注入请求标题与字幕而不修改原始模板值", () => {
  const baseTrack: LoadedCloudTrack = {
    id: "t-title",
    spriteId: "sp-1",
    textTarget: "title",
    language: "zh",
    textProp: "layer.text",
    keywordsProp: "layer.keywords",
    startSeconds: 0,
    durationSeconds: 3,
    width: 1080,
    height: 1920,
    fps: 30,
    nativeDurationInFrames: 90,
    values: { layer: { text: "模板示例标题", keywords: ["示例"] }, color: "#fff" },
    transform: {},
    hostRaw: "{}",
    patchedBundleJs: "{}",
    fonts: [],
  };

  const substituted: LoadedCloudTrack = { ...baseTrack, language: "zh" };
  const result = applyRequestedText(substituted, { title: "真实业务标题", subtitle: "真实字幕" });
  expect((result.values.layer as Record<string, unknown>).text).toBe("真实业务标题");
  expect((result.values.layer as Record<string, unknown>).keywords).toEqual([]);
  // 原对象保持不变。
  expect((baseTrack.values.layer as Record<string, unknown>).text).toBe("模板示例标题");
  expect((baseTrack.values.layer as Record<string, unknown>).keywords).toEqual(["示例"]);

  const subtitleTrack: LoadedCloudTrack = {
    ...baseTrack,
    language: "zh",
    id: "t-sub",
    textTarget: "subtitle",
    textProp: "text",
    keywordsProp: "keywords",
    values: { text: "旧字幕", keywords: ["旧"] },
  };
  const substitutedSub = applyRequestedText(subtitleTrack, { subtitle: "新字幕内容" });
  expect(substitutedSub.values.text).toBe("新字幕内容");
  expect(substitutedSub.values.keywords).toEqual([]);
});

// 场景：resolveTrackFrame 在循环模式下仍保留轨道起止区间，并在不同 Sprite 帧率间按秒准确换算。
test("resolveTrackFrame 保留轨道可见区间并正确换算不同 Sprite FPS", () => {
  const track = { startSeconds: 2, durationSeconds: 3, fps: 60, nativeDurationInFrames: 90 };

  // 起点前（1.5s）即使 loopToFill=true 仍不可见。
  expect(
    resolveTrackFrame({ frame: 45, compositionFps: 30, compositionDurationInFrames: 300, track, loopToFill: true }).visible,
  ).toBe(false);

  // 2.5s 处于 [2, 5) 区间内，相对起点经过 0.5s，对应 60fps Sprite 的第 30 帧。
  const mid = resolveTrackFrame({ frame: 75, compositionFps: 30, compositionDurationInFrames: 300, track, loopToFill: true });
  expect(mid.visible).toBe(true);
  expect(mid.localFrame).toBe(30);

  // 4.0s 相对起点经过 2.0s（120 帧 @ 60fps），loopToFill=true 对 90 帧取模为第 30 帧。
  const looped = resolveTrackFrame({ frame: 120, compositionFps: 30, compositionDurationInFrames: 300, track, loopToFill: true });
  expect(looped.visible).toBe(true);
  expect(looped.localFrame).toBe(30);

  // 5.5s 超出 [2, 5) 区间后不可见。
  expect(
    resolveTrackFrame({ frame: 165, compositionFps: 30, compositionDurationInFrames: 300, track, loopToFill: true }).visible,
  ).toBe(false);
});

// 场景：mergeTaskStatus 拒绝迟到的非终态响应覆盖同一任务的终态结果。
test("mergeTaskStatus 防止过期刷新覆盖已终态任务", () => {
  const finished = {
    taskId: "t-1",
    status: "succeeded" as const,
    stage: "completed",
    result: { videoUrl: "https://oss.example.com/done.mp4", durationSeconds: 5 },
    error: null,
    createdAt: "2026-12-18T00:00:00Z",
    updatedAt: "2026-12-18T00:01:00Z",
  };
  const stale = { ...finished, status: "processing" as const, stage: "rendering", result: null };
  expect(mergeTaskStatus(finished, stale)).toBe(finished);
});

// 场景：提交失败重试沿用同一幂等 requestId；POST 成功但首次 GET 失败时仍保留 taskId 且后续查询可恢复。
test("幂等重试复用 requestId 且首次状态查询失败不丢失 taskId", async () => {
  const postBodies: Record<string, unknown>[] = [];
  let postCount = 0;
  let getCount = 0;

  fetchMock.mockImplementation((async (url, init) => {
    const href = String(url);
    if (href.endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (href.includes(`/template/${savedTemplate().template_id}`)) {
      return Response.json({
        template: {
          name: savedTemplate().name,
          tracks: { tracks: [{ id: "t1", target: "remotion", spriteId: "sp-1", start: 0, duration: 5 }] },
        },
      });
    }
    if (href.endsWith("/api/sprites/sp-1")) return Response.json({ textProp: "text" });
    if (href.endsWith("/api/sprites/sp-1/preview")) {
      return new Response(
        '<!doctype html><html><body><div id="root"></div><script type="application/json" id="imv-preview-host">{"config":{"text":"示例"}}</script><script>/* imv-preview-protocol 3 */ (()=>{var init={composition:{width:1080,height:1920,fps:30,duration_in_frames:90}};function App(){return (0,j.jsx)(P,{ref:r,component:C,inputProps:{}});}function m(){(0,d.createRoot)(document.getElementById("root")).render((0,j.jsx)(App,{}));}m();})();</script></body></html>',
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (href.endsWith("/api/v1/video-compositions") && init?.method === "POST") {
      postCount += 1;
      postBodies.push(JSON.parse(String(init.body)));
      if (postCount <= 2) throw new Error(`网络超时 ${postCount}`);
      return Response.json({ code: 200, message: "操作成功", data: "22222222-2222-4222-8222-222222222222" });
    }
    if (href.endsWith("/api/v1/video-compositions/22222222-2222-4222-8222-222222222222")) {
      getCount += 1;
      if (getCount === 1) throw new Error("首次查询瞬态失败");
      return Response.json({
        taskId: "22222222-2222-4222-8222-222222222222",
        status: "succeeded",
        stage: "completed",
        result: { videoUrl: "https://oss.example.com/final.mp4", durationSeconds: 5 },
        error: null,
        createdAt: "2026-12-18T00:00:00Z",
        updatedAt: "2026-12-18T00:01:00Z",
      });
    }
    return Response.json({});
  }) as typeof fetch);

  render(<ClientOverlayWorkspace />);
  const tplButton = await screen.findByRole("button", { name: savedTemplate().name });
  fireEvent.click(tplButton);
  await waitFor(() => expect(screen.getByText(/已加载「/)).toBeTruthy());

  fireEvent.change(screen.getByLabelText(/透明叠加视频公网直链/), {
    target: { value: "https://oss.joyfile.net/a/overlay.webm" },
  });
  fireEvent.change(screen.getByLabelText(/底片素材公网直链/), {
    target: { value: "https://oss.joyfile.net/a/bg.mp4" },
  });

  fireEvent.change(screen.getByLabelText(/可选配音 HTTPS 直链/), { target: { value: "https://oss.example.com/a.wav" } });
  fireEvent.change(screen.getByLabelText(/字幕文案/), { target: { value: "配音原稿" } });
  // 第一次提交网络失败，重试第二次必须复用同一个 requestId。
  fireEvent.click(screen.getByRole("button", { name: "提交云端 IMS 叠加" }));
  await waitFor(() => expect(screen.getByText("网络超时 1")).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: "提交云端 IMS 叠加" }));

  // 仅配音文案改变也须分配新键，受理后即使首次 GET 失败也保留 taskId。
  await screen.findByText("网络超时 2");
  fireEvent.change(screen.getByLabelText(/字幕文案/), { target: { value: "修订稿" } });
  fireEvent.click(screen.getByRole("button", { name: "提交云端 IMS 叠加" }));
  await waitFor(() => expect(screen.getByText(/任务 22222222-2222-4222-8222-222222222222/)).toBeTruthy());
  expect(postBodies).toHaveLength(3);
  expect(postBodies[2].copy).toBe("修订稿");
  expect(postBodies[2].requestId).not.toBe(postBodies[1].requestId);
  expect(postBodies[0].requestId).toBe(postBodies[1].requestId);
  expect(typeof postBodies[0].requestId).toBe("string");

  // 再次查询后恢复到 succeeded 成片结果。
  fireEvent.click(screen.getByRole("button", { name: "查询进度" }));
  await waitFor(() => expect(screen.getByText("https://oss.example.com/final.mp4")).toBeTruthy());
});

// 场景：selectActiveRemotionTracks 对齐服务端规则，继承绑定文字对象起止时间并过滤禁用/英文关闭/转场轨；且加载时不请求 405 的 GET /api/sprites/{id}。
test("selectActiveRemotionTracks 继承绑定文字时序且不请求不存在的 Sprite 详情路由", async () => {
  const plans = selectActiveRemotionTracks({
    transitionEnabled: true,
    tracks: [
      { id: "title-zh", target: "title", language: "zh", enabled: true, startMode: "seconds", start: 2, duration: 4 },
      { id: "sub-en", target: "subtitle", language: "en", enabled: false, startMode: "seconds", start: 0, duration: 5 },
      { id: "rm-title", target: "remotion", spriteId: "sp-title", textTarget: "title", language: "zh", start: 0, duration: 10 },
      { id: "rm-sub-en", target: "remotion", spriteId: "sp-sub-en", textTarget: "subtitle", language: "en", start: 0, duration: 5 },
      { id: "rm-trans", target: "remotion", spriteId: "sp-trans", transitionBoundary: 1, start: 0, duration: 1 },
      { id: "rm-disabled", target: "remotion", spriteId: "sp-off", enabled: false, start: 0, duration: 5 },
    ],
  });
  expect(plans).toHaveLength(1);
  expect(plans[0].track.id).toBe("rm-title");
  expect(plans[0].startSeconds).toBe(2);
  expect(plans[0].durationSeconds).toBe(4);

  const requestedUrls: string[] = [];
  fetchMock.mockImplementation((async (url) => {
    const href = String(url);
    requestedUrls.push(href);
    if (href.endsWith("/template/tpl-2")) {
      return Response.json({
        template: {
          name: "规则测试模板",
          tracks: {
            tracks: [
              { id: "title-zh", target: "title", language: "zh", enabled: true, startMode: "percent", start: 20, duration: 3 },
              { id: "rm-title", target: "remotion", spriteId: "sp-99", textTarget: "title", language: "zh", start: 0, duration: 10 },
            ],
          },
        },
      });
    }
    if (href.endsWith("/api/sprites/sp-99/preview")) {
      return new Response(
        '<!doctype html><html><body><div id="root"></div><script type="application/json" id="imv-preview-host">{"config":{"text":"默认标题"}}</script><script>/* imv-preview-protocol 3 */ (()=>{var init={composition:{width:1080,height:1920,fps:30,duration_in_frames:90}};function App(){return (0,j.jsx)(P,{ref:r,component:C,inputProps:{}});}function m(){(0,d.createRoot)(document.getElementById("root")).render((0,j.jsx)(App,{}));}m();})();</script></body></html>',
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    throw new Error(`不应请求此接口: ${href}`);
  }) as typeof fetch);

  const bundle = await loadCloudTemplateBundle("https://api.example.com", "tpl-2", () => {});
  expect(requestedUrls.some((u) => /\/api\/sprites\/sp-99$/.test(u))).toBe(false);
  expect(bundle.tracks[0].startPercent).toBe(20);
  expect(bundle.tracks[0].durationSeconds).toBe(3);

  // 百分比起点 20% 对应 10 秒成片的第 2 秒：第 1.5 秒不可见，第 2.5 秒可见。
  expect(
    resolveTrackFrame({ frame: 45, compositionFps: 30, compositionDurationInFrames: 300, track: bundle.tracks[0], loopToFill: false }).visible,
  ).toBe(false);
  expect(
    resolveTrackFrame({ frame: 75, compositionFps: 30, compositionDurationInFrames: 300, track: bundle.tracks[0], loopToFill: false }).visible,
  ).toBe(true);
});

// 场景：双语气泡保留两组文案并同步出现，按实际帧边界裁短动画，业务标题和字幕不能替换其内容。
test("端侧导出使用气泡固定文案和独立的百分比时间", async () => {
  const remotion = { fixedText: "今日\n限量", fixedTextEn: "Today\nLimited" };
  const track = { id: "offer", spriteId: "blue", target: "remotion", startMode: "percent", start: 15.1, duration: 2, editor: { remotion } };
  const config = { text: "示例", textEn: "Example", keywords: ["示例"], lineStartFrames: [0, 0, 30, 30] };
  fetchMock.mockImplementation((async (url) => {
    if (String(url).endsWith("/template/demo")) return Response.json({ template: { tracks: { tracks: [track] } } });
    return new Response([
      `<script type="application/json" id="imv-preview-host">${JSON.stringify({ config })}</script>`,
      '<script>/* imv-preview-protocol 3 */ (()=>{var init={composition:{width:1080,height:1920,fps:30,duration_in_frames:90}};function App(){return (0,j.jsx)(P,{ref:r,component:C,inputProps:{}});}function m(){(0,d.createRoot)(document.getElementById("root")).render((0,j.jsx)(App,{}));}m();})();</script>',
    ].join(""));
  }) as typeof fetch);
  const bundle = await loadCloudTemplateBundle("https://api.example.com", "demo", () => {});
  const bubble = applyRequestedText(bundle.tracks[0], { title: "业务标题", subtitle: "切片" });
  expect(bubble.values).toEqual({ text: remotion.fixedText, textEn: remotion.fixedTextEn, keywords: [], lineStartFrames: [0, 0, 0, 0] });
  const frames = [44, 45, 104, 105].map((frame) => resolveTrackFrame({
    frame, compositionFps: 30, compositionDurationInFrames: 300, track: bubble, loopToFill: false,
  }));
  expect(frames.map((item) => item.visible)).toEqual([false, true, true, false]);
  expect(frames[2]).toMatchObject({ localFrame: 59, targetInnerFrames: 60 });
  // 8.2 秒的 25% 恰好是第 61.5 帧，端侧也须从第 62 帧开始显示。
  const halfFrame = { ...bubble, startPercent: 25, durationSeconds: 1 };
  expect([61, 62, 91, 92].map((frame) => resolveTrackFrame({
    frame, compositionFps: 30, compositionDurationInFrames: 246, track: halfFrame, loopToFill: false,
  }).visible)).toEqual([false, true, true, false]);
});

// 场景：弱网重载后能从 localStorage 恢复待确认幂等键与活跃任务；损坏记录安全回退。
test("overlayState 按服务地址持久化并恢复幂等键与活跃任务", () => {
  const base = "https://api.persist.test";
  saveOverlayState(base, {
    pendingRequestId: "req-uuid-1",
    pendingSignature: '["tpl","url"]',
    activeTask: {
      taskId: "task-uuid-1",
      status: "processing",
      stage: "rendering",
      result: null,
      error: null,
      createdAt: "2026-12-21T00:00:00Z",
      updatedAt: "2026-12-21T00:00:10Z",
    },
  });
  const restored = loadOverlayState(base);
  expect(restored.pendingRequestId).toBe("req-uuid-1");
  expect(restored.activeTask?.taskId).toBe("task-uuid-1");

  localStorage.setItem("imv.client_overlay.v1:https://broken.test", "{invalid");
  expect(loadOverlayState("https://broken.test")).toEqual({
    pendingRequestId: null,
    pendingSignature: null,
    activeTask: null,
  });
});

// 场景：解析公网直链自动区分视频/图片，分镜时长支持 0.1 秒精度并校验越界输入。
test("parseAssetUrls 与 buildSubtitleCues 解析公网素材与自由分镜时长", () => {
  const assets = parseAssetUrls(
    "https://oss.example.com/clips/intro.mp4\n不是链接\nhttps://oss.example.com/pics/cover.jpg?x=1\n",
  );
  expect(assets).toHaveLength(2);
  expect(assets[0]).toMatchObject({ label: "intro.mp4", type: "video" });
  expect(assets[1]).toMatchObject({ label: "cover.jpg", type: "image" });

  const built = buildSubtitleCues([
    { text: "第一镜开场", seconds: "1.5" },
    { text: "   ", seconds: "0.5" },
    { text: "第三镜收尾", seconds: "2.3" },
  ]);
  expect(built.shotDurations).toEqual([1.5, 0.5, 2.3]);
  expect(built.totalSeconds).toBe(4.3);
  expect(built.fullCopy).toBe("第一镜开场\n第三镜收尾");
  expect(built.cues).toEqual([
    { text: "第一镜开场", startSeconds: 0, endSeconds: 1.5 },
    { text: "第三镜收尾", startSeconds: 2, endSeconds: 4.3 },
  ]);

  expect(() => buildSubtitleCues([{ text: "异常精度", seconds: "1.25" }])).toThrow(/十分之一秒/);
  expect(() => buildSubtitleCues([{ text: "超长", seconds: "600.1" }])).toThrow(/600 秒/);
});

// 场景：planShots 支持均衡轮换、四镜及以上连续三镜去重、共享组不重复、单镜锁定，randomPlan 避开已选方案。
test("planShots 与 randomPlan 正确执行均衡轮换、三镜去重与低重合抽样", () => {
  const groups = [
    { name: "组A", items: ["a1", "a2", "a3"] },
    { name: "组B", items: ["b1", "b2", "b3"] },
    { name: "组C", items: ["c1", "c2", "c3"] },
    { name: "组D", items: ["d1", "d2", "d3"] },
  ];

  // 均衡模式按最大组长度轮换。
  const balanced = planShots(groups, [{ group: 0 }, { group: 1 }, { group: 2 }], "balanced");
  expect(balanced.total).toBe(3n);
  expect(balanced.at(0n)).toEqual(["a1", "b1", "c1"]);
  expect(balanced.at(2n)).toEqual(["a3", "b3", "c3"]);

  // 4 镜全组合触发 uniqueTriples：每个连续三镜窗口在全部方案中绝不重复。
  const all = planShots(groups, [{ group: 0 }, { group: 1 }, { group: 2 }, { group: 3 }], "all");
  expect(all.total).toBe(27n);
  const win0 = new Set<string>();
  const win1 = new Set<string>();
  for (let i = 0n; i < all.total; i += 1n) {
    const plan = all.at(i);
    win0.add(plan.slice(0, 3).join("|"));
    win1.add(plan.slice(1, 4).join("|"));
  }
  expect(win0.size).toBe(27);
  expect(win1.size).toBe(27);

  // 共享同一素材组时同一方案内不出现重复素材，且支持单镜锁定。
  const shared = planShots(
    [{ name: "共享组", items: ["s1", "s2", "s3", "s4", "s5"] }],
    [{ group: 0, fixed: 0 }, { group: 0 }, { group: 0 }, { group: 0 }],
    "all",
  );
  expect(shared.total > 0n).toBe(true);
  for (let i = 0n; i < shared.total; i += 1n) {
    const row = shared.at(i);
    expect(row[0]).toBe("s1");
    expect(new Set(row).size).toBe(4);
  }

  // randomPlan 优先避开当前与已选方案。
  const first = balanced.at(0n);
  const second = balanced.at(1n);
  const pickedIdx = randomPlan(balanced, first, [second], (x) => x);
  expect(pickedIdx).not.toBeNull();
  const picked = balanced.at(pickedIdx!);
  expect(samePlan(picked, first, (x) => x)).toBe(false);
  expect(samePlan(picked, second, (x) => x)).toBe(false);
  expect(picked).toEqual(["a3", "b3", "c3"]);
  expect(randomPlan(balanced, first, [second, picked], (x) => x)).toBe(0n);
  expect(randomPlan(balanced, first, [first, second, picked], (x) => x)).toBeNull();
});

// 场景：resolveTrackCueFrame 在分镜字幕时间轴跨镜切换文案并归零局部帧，空白间隔隐藏字幕。
test("resolveTrackCueFrame 跨镜切换分镜字幕并按每镜起点重置动画帧", () => {
  const baseTrack: LoadedCloudTrack = {
    id: "t-sub",
    spriteId: "sp-sub",
    textTarget: "subtitle",
    language: "zh",
    textProp: "text",
    keywordsProp: "keywords",
    startSeconds: 0,
    durationSeconds: null,
    width: 1080,
    height: 1920,
    fps: 30,
    nativeDurationInFrames: 90,
    values: { text: "旧模板示例", keywords: ["旧"] },
    transform: {},
    hostRaw: "{}",
    patchedBundleJs: "{}",
    fonts: [],
  };
  const cues = [
    { text: "第一镜口播", startSeconds: 0, endSeconds: 1.5 },
    { text: "第二镜口播", startSeconds: 2.0, endSeconds: 3.5 },
    { text: "第三镜口播", startSeconds: 3.5, endSeconds: 5.0 },
  ];
  const track = applyRequestedText(baseTrack, { subtitleCues: cues });
  expect(track.values.text).toBe("第一镜口播");
  expect(track.values.keywords).toEqual([]);
  expect(track.subtitleCues).toEqual(cues);

  // 0.5s -> 第一镜第 15 帧。
  const shot1 = resolveTrackCueFrame({ frame: 15, compositionFps: 30, compositionDurationInFrames: 150, track, loopToFill: false });
  expect(shot1).toMatchObject({ visible: true, activeText: "第一镜口播", localFrame: 15 });

  // 1.7s -> 处于第一镜与第二镜之间的空档，隐藏字幕。
  const gap = resolveTrackCueFrame({ frame: 51, compositionFps: 30, compositionDurationInFrames: 150, track, loopToFill: false });
  expect(gap.visible).toBe(false);
  expect(gap.activeText).toBeNull();

  // 2.0s -> 第二镜起点，localFrame 归零为 0。
  const shot2Start = resolveTrackCueFrame({ frame: 60, compositionFps: 30, compositionDurationInFrames: 150, track, loopToFill: false });
  expect(shot2Start).toMatchObject({ visible: true, activeText: "第二镜口播", localFrame: 0 });

  // 4.0s -> 第三镜已过 0.5s，localFrame 为 15。
  const shot3Mid = resolveTrackCueFrame({ frame: 120, compositionFps: 30, compositionDurationInFrames: 150, track, loopToFill: false });
  expect(shot3Mid).toMatchObject({ visible: true, activeText: "第三镜口播", localFrame: 15 });
});

// 场景：buildOverlayCompositionPayload 支持多镜头素材与可选 HTTPS audioUrl（有配音走 materials_voice，无配音走 materials_silent）。
test("buildOverlayCompositionPayload 支持多镜头素材数组与可选 HTTPS audioUrl", () => {
  const materials = [
    { fileUrl: "https://oss.example.com/a1.mp4", type: "video" as const },
    { fileUrl: "https://oss.example.com/b1.mp4", type: "video" as const },
  ];
  const voiced = buildOverlayCompositionPayload({
    styleId: "tpl-1",
    overlayUrl: "https://oss.example.com/overlay.webm",
    materials,
    audioUrl: "https://oss.example.com/voice.wav",
    copy: "第一镜\n第二镜",
    durationSeconds: 5,
    title: "标题",
  });
  expect(voiced).toEqual({
    styleId: "tpl-1",
    overlayUrl: "https://oss.example.com/overlay.webm",
    audioUrl: "https://oss.example.com/voice.wav",
    copy: "第一镜\n第二镜",
    title: "标题",
    materials,
    packRules: { backgroundMusic: { audioSwitch: false } },
  });

  const silent = buildOverlayCompositionPayload({
    styleId: "tpl-1",
    overlayUrl: "https://oss.example.com/overlay.webm",
    materials,
    shotDurations: [2, 2.5],
    durationSeconds: 4.5,
  });
  expect(silent).toEqual({
    styleId: "tpl-1",
    overlayUrl: "https://oss.example.com/overlay.webm",
    materials,
    processRules: { videoDuration: 4.5, shotDurations: [2, 2.5] },
    packRules: { backgroundMusic: { audioSwitch: false } },
  });

  expect(() =>
    buildOverlayCompositionPayload({
      styleId: "tpl-1",
      overlayUrl: "https://oss.example.com/overlay.webm",
      materials,
      audioUrl: "http://insecure.example.com/voice.wav",
      durationSeconds: 5,
    }),
  ).toThrow(/HTTPS/);
});

// 场景：uploadClientOverlay 以 multipart/form-data 上传透明 WebM 至服务端并返回 ZOS overlayUrl。
test("uploadClientOverlay 上传透明 WebM 并解析服务端返回的 overlayUrl", async () => {
  let capturedUrl = "";
  let capturedBody: BodyInit | null | undefined;
  fetchMock.mockImplementation((async (url, init) => {
    capturedUrl = String(url);
    capturedBody = init?.body;
    return Response.json(
      {
        overlayUrl: "https://oss.joyfile.net/imv/video_composition/overlays/u1/overlay.webm",
        duration: 5.0,
        width: 1080,
        height: 1920,
        fps: 30,
        frames: 150,
        bytes: 4096,
      },
      { status: 201 },
    );
  }) as typeof fetch);

  const blob = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: "video/webm" });
  const uploaded = await uploadClientOverlay(blob, "overlay.webm", "https://api.example.com");
  expect(capturedUrl).toBe("https://api.example.com/api/v1/video-compositions/overlays");
  expect(capturedBody instanceof FormData).toBe(true);
  expect((capturedBody as FormData).get("file")).toBeTruthy();
  expect(uploaded.overlayUrl).toBe("https://oss.joyfile.net/imv/video_composition/overlays/u1/overlay.webm");
  expect(uploaded.frames).toBe(150);
});

// 场景：只去重同组完整直链，无法用重复粘贴的同一素材填满共享组的两镜。
test("同组去重保留第一次出现的位置与签名差异", () => {
  const url = "https://cdn.example.com/a.jpg";
  const items = parseAssetUrls(`${url}\n ${url}  \n${url}?v=2`);
  expect(items.map((item) => item.url)).toEqual([url, `${url}?v=2`]);
  const one = parseAssetUrls(`${url}\n${url}`);
  expect(() => planShots([{ name: "共享组", items: one }], [{ group: 0 }, { group: 0 }], "balanced")).toThrow(/素材不足/);
});

/** 复用包含示例字幕的模板，交由各测试单独控制上传、合成和查询响应。 */
function mockStoryboard(handle: (href: string, init?: RequestInit) => Promise<Response>) {
  fetchMock.mockImplementation((async (url, init) => {
    const href = String(url);
    if (href.endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (href.includes(`/template/${savedTemplate().template_id}`)) {
      return Response.json({
        template: {
          name: savedTemplate().name,
          tracks: {
            tracks: [
              { id: "sub-zh", target: "subtitle", language: "zh", enabled: true },
              { id: "t1", target: "remotion", spriteId: "sp-1", textTarget: "subtitle", language: "zh", start: 0 },
            ],
          },
        },
      });
    }
    if (href.endsWith("/api/sprites/sp-1/preview")) {
      return new Response(
        '<!doctype html><html><body><div id="root"></div><script type="application/json" id="imv-preview-host">{"config":{"text":"示例"}}</script><script>/* imv-preview-protocol 3 */ (()=>{var init={composition:{width:1080,height:1920,fps:30,duration_in_frames:90}};function App(){return (0,j.jsx)(P,{ref:r,component:C,inputProps:{}});}function m(){(0,d.createRoot)(document.getElementById("root")).render((0,j.jsx)(App,{}));}m();})();</script></body></html>',
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    return handle(href, init);
  }) as typeof fetch);
}

// 场景：重选模板可以取消旧上传，新渲染不显示单段旧字幕，旧上传迟到也不能覆盖新地址。
test("分镜空字幕、切换模板和过期叠加地址按最新配置生效", async () => {
  spyOn(webRenderer, "canRenderMediaOnWeb").mockResolvedValue({ canRender: true } as webRenderer.CanRenderMediaOnWebResult);
  const encode = spyOn(webRenderer, "renderMediaOnWeb").mockResolvedValue({
    getBlob: async () => new Blob(["透明视频"], { type: "video/webm" }),
  } as Awaited<ReturnType<typeof webRenderer.renderMediaOnWeb>>);
  let release!: (response: Response) => void;
  const firstUpload = new Promise<Response>((resolve) => { release = resolve; });
  const signals: AbortSignal[] = [];
  const url = "https://cdn.example.com/new.webm";
  mockStoryboard(async (href, init) => {
    if (href.endsWith("/overlays")) {
      signals.push(init!.signal!);
      return signals.length === 1 ? firstUpload : Response.json({ overlayUrl: url });
    }
    return Response.json({});
  });
  render(<ClientOverlayWorkspace />);
  const template = await screen.findByRole("button", { name: savedTemplate().name });
  fireEvent.click(template);
  await screen.findByText(/已加载「/);
  fireEvent.change(screen.getByLabelText(/字幕文案/), { target: { value: "旧单段字幕" } });
  fireEvent.click(screen.getByRole("button", { name: "开启分镜排序模式" }));
  const renderButton = screen.getByRole("button", { name: /开始端侧渲染 WEBM/ });
  fireEvent.click(renderButton);
  await waitFor(() => expect(signals).toHaveLength(1));
  const { tracks } = encode.mock.calls[0][0].inputProps as { tracks: LoadedCloudTrack[] };
  expect(resolveTrackCueFrame({
    frame: 12, compositionFps: 30, compositionDurationInFrames: 150, track: tracks[0], loopToFill: false,
  }).visible).toBe(false);

  fireEvent.click(template);
  expect(signals[0].aborted).toBe(true);
  await screen.findByText(/已加载「/);
  fireEvent.click(renderButton);
  const overlay = screen.getByLabelText(/透明叠加视频公网直链/) as HTMLInputElement;
  await waitFor(() => expect(overlay.value).toBe(url));
  await act(async () => release(Response.json({ overlayUrl: "https://cdn.example.com/old.webm" })));
  expect(overlay.value).toBe(url);

  // 分镜校验独立于自动上传的指纹，改回有效配置后可手填新的地址。
  fireEvent.change(screen.getByLabelText("素材组 1 链接"), { target: { value: "https://cdn.example.com/a.jpg" } });
  fireEvent.change(screen.getByLabelText("素材组 2 链接"), { target: { value: "https://cdn.example.com/b.jpg" } });
  fireEvent.click(screen.getByRole("checkbox"));
  const submit = screen.getByRole("button", { name: /批量提交已选 1 套/ }) as HTMLButtonElement;
  expect(submit.disabled).toBe(false);
  fireEvent.change(screen.getByLabelText("第 1 镜时长"), { target: { value: "0" } });
  expect(submit.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("第 1 镜时长"), { target: { value: "4" } });
  expect(submit.disabled).toBe(true);
  fireEvent.change(overlay, { target: { value: "https://cdn.example.com/manual.webm" } });
  expect(submit.disabled).toBe(false);
});

// 场景：分镜排序模式下勾选多套方案并批量提交 IMS，全部复用同一 overlayUrl 但按方案携带不同顺序的 materials 与独立 requestId。
test("分镜排序模式批量提交复用同一 overlayUrl 并按方案提交不同镜头序列", async () => {
  const submittedPayloads: Record<string, unknown>[] = [];
  let seq = 0;

  const timers = spyOn(window, "setInterval");
  let gets = 0;
  mockStoryboard(async (href, init) => {
    if (href.endsWith("/api/v1/video-compositions") && init?.method === "POST") {
      seq += 1;
      submittedPayloads.push(JSON.parse(String(init.body)));
      if (seq === 2) throw new Error("批次响应丢失");
      return Response.json({ code: 200, message: "操作成功", data: `33333333-3333-4333-8333-33333333333${seq}` });
    }
    if (href.includes("/api/v1/video-compositions/")) {
      if (++gets <= 2) throw new Error("整轮网络中断");
      return Response.json({ taskId: href.split("/").pop(), status: "succeeded", stage: "completed" });
    }
    return Response.json({});
  });

  const view = render(<ClientOverlayWorkspace />);
  fireEvent.click(screen.getByRole("button", { name: "开启分镜排序模式" }));
  fireEvent.click(await screen.findByRole("button", { name: savedTemplate().name }));
  await waitFor(() => expect(screen.getByText(/已加载「/)).toBeTruthy());

  // 填写两镜口播与秒数（1.5 + 2.5 = 4.0s）。
  fireEvent.change(screen.getByLabelText("第 1 镜口播"), { target: { value: "开场第一镜" } });
  fireEvent.change(screen.getByLabelText("第 1 镜时长"), { target: { value: "1.5" } });
  fireEvent.change(screen.getByLabelText("第 2 镜口播"), { target: { value: "第二镜特写" } });
  fireEvent.change(screen.getByLabelText("第 2 镜时长"), { target: { value: "2.5" } });

  // 粘贴两组公网视频直链，本地自动生成 2 套均衡方案。
  fireEvent.change(screen.getByLabelText("素材组 1 链接"), {
    target: { value: "https://oss.example.com/g1_a.mp4\nhttps://oss.example.com/g1_b.mp4" },
  });
  fireEvent.change(screen.getByLabelText("素材组 2 链接"), {
    target: { value: "https://oss.example.com/g2_a.mp4\nhttps://oss.example.com/g2_b.mp4" },
  });

  // 勾选两套排序方案，填入同一 overlayUrl 与可选 HTTPS audioUrl。
  const checkboxes = screen.getAllByRole("checkbox");
  expect(checkboxes).toHaveLength(2);
  fireEvent.click(checkboxes[0]);
  fireEvent.click(checkboxes[1]);

  fireEvent.change(screen.getByLabelText(/透明叠加视频公网直链/), {
    target: { value: "https://oss.joyfile.net/imv/video_composition/overlays/shared/overlay.webm" },
  });
  fireEvent.change(screen.getByLabelText(/可选配音 HTTPS 直链/), {
    target: { value: "https://oss.joyfile.net/imv/voice/demo.wav" },
  });

  fireEvent.click(screen.getByRole("button", { name: /批量提交已选 2 套方案至 IMS/ }));
  await waitFor(() => expect(submittedPayloads).toHaveLength(2));

  expect(submittedPayloads[0].overlayUrl).toBe("https://oss.joyfile.net/imv/video_composition/overlays/shared/overlay.webm");
  expect(submittedPayloads[1].overlayUrl).toBe("https://oss.joyfile.net/imv/video_composition/overlays/shared/overlay.webm");
  expect(submittedPayloads[0].audioUrl).toBe("https://oss.joyfile.net/imv/voice/demo.wav");
  expect(submittedPayloads[0].processRules).toEqual({ shotDurations: [1.5, 2.5] });
  expect(submittedPayloads[0].copy).toBe("开场第一镜\n第二镜特写");
  expect(submittedPayloads[0].requestId).not.toBe(submittedPayloads[1].requestId);
  const materialSets = submittedPayloads.map((p) => (p.materials as { fileUrl: string }[]).map((m) => m.fileUrl));
  expect(materialSets).toContainEqual(["https://oss.example.com/g1_a.mp4", "https://oss.example.com/g2_a.mp4"]);
  expect(materialSets).toContainEqual(["https://oss.example.com/g1_b.mp4", "https://oss.example.com/g2_b.mp4"]);

  // 重载不自动重提。只重试丢失响应的第二套并保留已受理的第一套。
  await screen.findByText("批次响应丢失");
  view.unmount();
  render(<ClientOverlayWorkspace />);
  const retry = await screen.findByRole("button", { name: /按原请求重试/ });
  expect(submittedPayloads).toHaveLength(2);
  fireEvent.click(retry);
  await waitFor(() => expect(screen.getAllByText(/queued \/ queued/)).toHaveLength(2));
  expect(submittedPayloads).toHaveLength(3);
  expect(submittedPayloads[2]).toEqual(submittedPayloads[1]);

  // 触发同一个周期回调两次，整轮查询断线也能在下一轮恢复。
  const poll = timers.mock.calls.filter(([, ms]) => ms === 5000).pop()?.[0];
  if (typeof poll !== "function") throw new Error("未安排批量查询");
  await act(async () => { poll(); });
  expect(gets).toBe(2);
  await act(async () => { poll(); });
  await waitFor(() => expect(screen.getAllByText(/succeeded \/ completed/)).toHaveLength(2));
  expect(gets).toBe(4);
});

// 场景：超大共用素材组在分配前即拦截，避免同步构造数百万方案导致 UI 线程 OOM；编辑素材链接列表时保留原锁定直链。
test("超大共用素材组去重全组合提前报错，且增删链接保留锁定素材对应直链", async () => {
  const hugePool = Array.from({ length: 200 }, (_, i) => `clip-${i}`);
  expect(() =>
    planShots(
      [{ name: "大素材组", items: hugePool }],
      [{ group: 0 }, { group: 0 }, { group: 0 }, { group: 0 }],
      "all",
    ),
  ).toThrow(new RegExp(String(MAX_SHARED_PLANS)));

  fetchMock.mockImplementation((async (url) => {
    if (String(url).endsWith("/template")) return jsonListResponse([savedTemplate()]);
    return Response.json({});
  }) as typeof fetch);

  render(<ClientOverlayWorkspace />);
  fireEvent.click(screen.getByRole("button", { name: "开启分镜排序模式" }));
  const group1Textarea = screen.getByLabelText("素材组 1 链接");
  fireEvent.change(group1Textarea, {
    target: {
      value: [
        "https://oss.example.com/a.mp4",
        "https://oss.example.com/b.mp4",
        "https://oss.example.com/c.mp4",
      ].join("\n"),
    },
  });
  // 第 1 镜锁定 b.mp4（当前下标 1）。
  const lockSelect = screen.getByLabelText("第 1 镜锁定素材") as HTMLSelectElement;
  fireEvent.change(lockSelect, { target: { value: "1" } });
  expect(lockSelect.value).toBe("1");

  // 删除首条 a.mp4 后，锁定必须重映射到新下标 0（仍指向 b.mp4，而不是漂移到 c.mp4）。
  fireEvent.change(group1Textarea, {
    target: { value: "https://oss.example.com/b.mp4\nhttps://oss.example.com/c.mp4" },
  });
  expect(lockSelect.value).toBe("0");

  // 删除 b.mp4 后，锁定自动清空为不锁定（option value 为 "-1"）。
  fireEvent.change(group1Textarea, {
    target: { value: "https://oss.example.com/c.mp4" },
  });
  expect(lockSelect.value).toBe("-1");
});

// 场景：另一标签页新增批次 B 后，当前标签页轮询旧批次 A 不得覆盖或删除 B；桌面内置后端映射到固定 embedded 键。
test("多标签页轮询按 requestId 合并保存不覆盖他页批次，且解析稳定作用域键", async () => {
  const scope = await resolveBatchScope("http://api.test:8000/");
  expect(scope).toEqual({ key: "imv.client_overlay.batch.v1:http://api.test:8000", tauri: false });

  const storageKey = scope.key;
  const jobA = {
    label: "方案 #1",
    payload: { styleId: "tpl-1", overlayUrl: "https://oss.example.com/ov.webm", materials: [{ fileUrl: "https://oss.example.com/a.mp4", type: "video" }] },
    requestId: "11111111-1111-4111-8111-111111111111",
    taskId: "task-a",
    status: "queued",
    stage: "queued",
    videoUrl: null,
    error: null,
  };
  const jobB = {
    label: "方案 #2",
    payload: { styleId: "tpl-1", overlayUrl: "https://oss.example.com/ov.webm", materials: [{ fileUrl: "https://oss.example.com/b.mp4", type: "video" }] },
    requestId: "22222222-2222-4222-8222-222222222222",
    taskId: "task-b",
    status: "queued",
    stage: "queued",
    videoUrl: null,
    error: null,
  };
  window.localStorage.setItem(storageKey, JSON.stringify([jobA]));

  fetchMock.mockImplementation((async (url) => {
    const href = String(url);
    if (href.endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (href.endsWith("/api/v1/video-compositions/task-a")) {
      return Response.json({
        taskId: "task-a",
        status: "succeeded",
        stage: "completed",
        result: { videoUrl: "https://oss.example.com/out-a.mp4" },
      });
    }
    return Response.json({});
  }) as typeof fetch);

  render(<ClientOverlayWorkspace />);
  fireEvent.click(screen.getByRole("button", { name: "开启分镜排序模式" }));
  await screen.findByText(/方案 #1/);

  // 模拟另一标签页在 localStorage 中写入新批次 jobB。
  window.localStorage.setItem(storageKey, JSON.stringify([jobA, jobB]));

  // 当前标签页刷新 jobA 状态后，localStorage 中必须同时保留 jobA（succeeded）和 jobB。
  fireEvent.click(screen.getByRole("button", { name: "刷新全部进度" }));
  await waitFor(() => {
    const stored = JSON.parse(window.localStorage.getItem(storageKey) ?? "[]") as { requestId: string; status: string }[];
    expect(stored.find((row) => row.requestId === jobA.requestId)?.status).toBe("succeeded");
    expect(stored.find((row) => row.requestId === jobB.requestId)?.status).toBe("queued");
  });
});

// 场景：重启恢复磁盘上遗留的 submitting 行后，显式重试沿用原 requestId；若已被其他标签页清除则跳过且不新造 UUID；迟到轮询也不复活已清理行。
test("崩溃恢复的 submitting 行可按原 requestId 显式重试，且不复活或重复提交已清理记录", async () => {
  const storageKey = "imv.client_overlay.batch.v1:http://api.test:8000";
  const crashedJob = {
    label: "方案 #1",
    payload: { styleId: "tpl-1", overlayUrl: "https://oss.example.com/ov.webm", materials: [{ fileUrl: "https://oss.example.com/a.mp4", type: "video" }] },
    requestId: "33333333-3333-4333-8333-333333333333",
    taskId: null,
    status: "submitting",
    stage: "submitting",
    videoUrl: null,
    error: null,
  };
  const activeJob = {
    label: "方案 #2",
    payload: { styleId: "tpl-1", overlayUrl: "https://oss.example.com/ov.webm", materials: [{ fileUrl: "https://oss.example.com/b.mp4", type: "video" }] },
    requestId: "44444444-4444-4444-8444-444444444444",
    taskId: "task-late",
    status: "queued",
    stage: "queued",
    videoUrl: null,
    error: null,
  };
  window.localStorage.setItem(storageKey, JSON.stringify([crashedJob, activeJob]));

  const postedRequestIds: string[] = [];
  let releaseLatePoll!: (res: Response) => void;
  const latePollPromise = new Promise<Response>((resolve) => {
    releaseLatePoll = resolve;
  });

  fetchMock.mockImplementation((async (url, init) => {
    const href = String(url);
    if (href.endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (href.endsWith("/api/v1/video-compositions") && init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}")) as { requestId: string };
      postedRequestIds.push(body.requestId);
      return Response.json({ data: "task-replayed-1" });
    }
    if (href.endsWith("/api/v1/video-compositions/task-late")) {
      return latePollPromise;
    }
    return Response.json({});
  }) as typeof fetch);

  render(<ClientOverlayWorkspace />);
  fireEvent.click(screen.getByRole("button", { name: "开启分镜排序模式" }));
  await screen.findByText(/方案 #1/);

  // 1) 发起对 activeJob 的轮询，在响应返回前模拟另一标签页已将其从 localStorage 清除。
  fireEvent.click(screen.getByRole("button", { name: "刷新全部进度" }));
  window.localStorage.setItem(storageKey, JSON.stringify([crashedJob]));
  await act(async () => {
    releaseLatePoll(
      Response.json({
        taskId: "task-late",
        status: "succeeded",
        stage: "completed",
        result: { videoUrl: "https://oss.example.com/late.mp4" },
      }),
    );
  });
  await waitFor(() => {
    const stored = JSON.parse(window.localStorage.getItem(storageKey) ?? "[]") as { requestId: string }[];
    expect(stored.map((r) => r.requestId)).toEqual([crashedJob.requestId]);
  });

  // 2) 崩溃遗留的 submitting 行仍可点击“按原请求重试未确认的方案”，并原样复用 crashedJob.requestId。
  fireEvent.click(screen.getByRole("button", { name: "按原请求重试未确认的方案" }));
  await waitFor(() => expect(postedRequestIds).toEqual([crashedJob.requestId]));
  await waitFor(() => {
    const stored = JSON.parse(window.localStorage.getItem(storageKey) ?? "[]") as { requestId: string; taskId: string | null }[];
    expect(stored[0]?.taskId).toBe("task-replayed-1");
  });

  // 3) 若磁盘上某未确认行已被其他标签页清除，旧页显式重试必须跳过而不新造 UUID。
  const staleUnconfirmed = { ...crashedJob, requestId: "55555555-5555-4555-8555-555555555555", taskId: null, status: "error", stage: "待确认" };
  window.localStorage.setItem(storageKey, JSON.stringify([staleUnconfirmed]));
  cleanup();
  render(<ClientOverlayWorkspace />);
  fireEvent.click(screen.getByRole("button", { name: "开启分镜排序模式" }));
  await screen.findByRole("button", { name: "按原请求重试未确认的方案" });
  window.localStorage.setItem(storageKey, JSON.stringify([]));
  fireEvent.click(screen.getByRole("button", { name: "按原请求重试未确认的方案" }));
  await screen.findByText(/未确认记录已由其他标签页更新或清除/);
  expect(postedRequestIds).toEqual([crashedJob.requestId]);
});

// 场景：422 等确定性校验拒绝记为可清理的 failed/已拒绝（重载后不退回待确认、不参与未确认重试），且浏览器禁用 localStorage 不崩溃工作区。
test("422 确定性拒绝可清理且重载保持状态，禁用 localStorage 时工作区正常渲染", async () => {
  const storageKey = "imv.client_overlay.batch.v1:http://api.test:8000";
  const pendingRow = {
    label: "方案 #1",
    payload: { styleId: "tpl-1", overlayUrl: "https://oss.example.com/ov.webm", materials: [{ fileUrl: "https://oss.example.com/a.mp4#preview", type: "video" }] },
    requestId: "66666666-6666-4666-8666-666666666666",
    taskId: null,
    status: "error",
    stage: "待确认",
    videoUrl: null,
    error: null,
  };
  window.localStorage.setItem(storageKey, JSON.stringify([pendingRow]));

  fetchMock.mockImplementation((async (url, init) => {
    const href = String(url);
    if (href.endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (href.endsWith("/api/v1/video-compositions") && init?.method === "POST") {
      return Response.json({ detail: "素材地址不能包含片段标识" }, { status: 422 });
    }
    return Response.json({});
  }) as typeof fetch);

  render(<ClientOverlayWorkspace />);
  fireEvent.click(screen.getByRole("button", { name: "开启分镜排序模式" }));
  fireEvent.click(await screen.findByRole("button", { name: "按原请求重试未确认的方案" }));

  // 422 后状态变为 failed / 已拒绝，不再出现重试按钮，但出现“清除已结束的任务”按钮。
  await screen.findByText(/failed \/ 已拒绝/);
  expect(screen.queryByRole("button", { name: "按原请求重试未确认的方案" })).toBeNull();
  expect(screen.getByRole("button", { name: "清除已结束的任务" })).toBeTruthy();

  // 重新挂载（模拟页面刷新）：依然保持 failed / 已拒绝，不退回待确认，并可被一键清除。
  cleanup();
  render(<ClientOverlayWorkspace />);
  fireEvent.click(screen.getByRole("button", { name: "开启分镜排序模式" }));
  await screen.findByText(/failed \/ 已拒绝/);
  expect(screen.queryByRole("button", { name: "按原请求重试未确认的方案" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "清除已结束的任务" }));
  await waitFor(() => expect(JSON.parse(window.localStorage.getItem(storageKey) ?? "[]")).toEqual([]));

  // 模拟浏览器禁止访问 localStorage：工作区正常挂载不抛错，并展示存储权限提示。
  cleanup();
  const originalStorage = Object.getOwnPropertyDescriptor(window, "localStorage");
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("SecurityError");
    },
  });
  try {
    render(<ClientOverlayWorkspace />);
    await screen.findByText("端侧透明叠加与云端协同合成");
    await screen.findByText(/无法读取本地批量任务记录/);
  } finally {
    if (originalStorage) Object.defineProperty(window, "localStorage", originalStorage);
  }
});

// 场景：纯 TS SHA-256 回退实现与标准 FIPS 180-4 向量一致，mergeUniqueUrls 去重合并地址。
test("sha256Pure 与 sha256Buffer 输出标准摘要，mergeUniqueUrls 去重追加直链", async () => {
  const enc = new TextEncoder();
  const abcBytes = enc.encode("abc");
  expect(sha256Pure(new Uint8Array(0))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  expect(sha256Pure(abcBytes)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  expect(await sha256Buffer(abcBytes.buffer)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

  expect(
    mergeUniqueUrls("https://oss.example.com/a.mp4\n", [
      "https://oss.example.com/a.mp4",
      "https://oss.example.com/b.mp4",
    ]),
  ).toBe("https://oss.example.com/a.mp4\nhttps://oss.example.com/b.mp4");
});

// 场景：uploadLocalMaterials 先批量 POST /materials/check 秒传查重，命中项零字节跳过，仅上传未命中文件。
test("uploadLocalMaterials 秒传命中跳过上传，仅上传未命中文件", async () => {
  const hitFile = new File([new Uint8Array([1, 2, 3, 4])], "clip1.mp4", { type: "video/mp4", lastModified: 1001 });
  const missFile = new File([new Uint8Array([5, 6, 7, 8])], "cover.jpeg", { type: "image/jpeg", lastModified: 1002 });
  const hitSha = await sha256Buffer(await hitFile.arrayBuffer());
  const missSha = await sha256Buffer(await missFile.arrayBuffer());

  const checkBodies: unknown[] = [];
  const uploadedFilenames: string[] = [];

  fetchMock.mockImplementation((async (url, init) => {
    const href = String(url);
    if (href.endsWith("/api/v1/video-compositions/materials/check")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      checkBodies.push(body);
      return Response.json({
        items: [
          {
            sha256: hitSha,
            exists: true,
            fileUrl: `https://oss.example.com/imv/video_composition/materials/${hitSha.slice(0, 2)}/${hitSha}.mp4`,
            type: "video",
          },
          {
            sha256: missSha,
            exists: false,
            fileUrl: null,
            type: "image",
          },
        ],
      });
    }
    if (href.endsWith("/api/v1/video-compositions/materials")) {
      const form = init?.body as FormData;
      const uploaded = form.get("file") as File;
      uploadedFilenames.push(uploaded.name);
      expect(form.get("sha256")).toBe(missSha);
      return Response.json(
        {
          fileUrl: `https://oss.example.com/imv/video_composition/materials/${missSha.slice(0, 2)}/${missSha}.jpg`,
          type: "image",
          sha256: missSha,
          bytes: 4,
          reused: false,
        },
        { status: 201 },
      );
    }
    throw new Error(`unexpected fetch: ${href}`);
  }) as typeof fetch);

  const batch = await uploadLocalMaterials([hitFile, missFile], "https://api.example.com");
  expect(checkBodies).toHaveLength(1);
  expect(uploadedFilenames).toEqual(["cover.jpeg"]);
  expect(batch.stats).toEqual({ total: 2, reused: 1, uploaded: 1 });
  expect(batch.urls).toEqual([
    `https://oss.example.com/imv/video_composition/materials/${hitSha.slice(0, 2)}/${hitSha}.mp4`,
    `https://oss.example.com/imv/video_composition/materials/${missSha.slice(0, 2)}/${missSha}.jpg`,
  ]);
});

// 场景：分镜素材组点击本地上传选择文件后自动秒传查重并填入 ZOS 公网链接。
test("分镜素材组本地上传自动秒传去重并写入素材直链列表", async () => {
  const fileA = new File([new Uint8Array([11, 12, 13])], "a.mp4", { type: "video/mp4", lastModified: 2001 });
  const fileB = new File([new Uint8Array([21, 22, 23])], "b.mp4", { type: "video/mp4", lastModified: 2002 });
  const shaA = await sha256Buffer(await fileA.arrayBuffer());
  const shaB = await sha256Buffer(await fileB.arrayBuffer());
  let uploadCount = 0;
  let resume!: () => void;
  const uploading = new Promise<void>((resolve) => { resume = resolve; });

  fetchMock.mockImplementation((async (url, init) => {
    const href = String(url);
    if (href.endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (href.endsWith("/api/v1/video-compositions/materials/check")) {
      return Response.json({
        items: [
          { sha256: shaA, exists: true, fileUrl: "https://oss.example.com/m/a.mp4", type: "video" },
          { sha256: shaB, exists: false, fileUrl: null, type: "video" },
        ],
      });
    }
    if (href.endsWith("/api/v1/video-compositions/materials") && init?.method === "POST") {
      uploadCount += 1;
      await uploading;
      return Response.json(
        { fileUrl: "https://oss.example.com/m/b.mp4", type: "video", sha256: shaB, bytes: 3, reused: false },
        { status: 201 },
      );
    }
    return Response.json({});
  }) as typeof fetch);

  render(<ClientOverlayWorkspace />);
  fireEvent.click(screen.getByRole("button", { name: "开启分镜排序模式" }));
  const input = screen.getByLabelText("上传素材组 1 本地素材") as HTMLInputElement;
  fireEvent.change(input, { target: { files: [fileA, fileB] } });
  await waitFor(() => expect(uploadCount).toBe(1));
  // 另一组在上传期间仍可编辑，当前组改名和新增组也必须保留。
  fireEvent.change(screen.getByLabelText("素材组 1 名称"), { target: { value: "新组名" } });
  fireEvent.change(screen.getByLabelText("素材组 2 链接"), { target: { value: "https://cdn.example.com/2.mp4" } });
  fireEvent.click(screen.getByRole("button", { name: "添加素材组" }));
  resume();

  await waitFor(() => expect(screen.getByText("已处理 2 个素材：秒传复用 1 个，新上传 1 个")).toBeTruthy());
  expect(uploadCount).toBe(1);
  expect(screen.getByLabelText<HTMLInputElement>("素材组 1 名称").value).toBe("新组名");
  expect(screen.getByLabelText<HTMLTextAreaElement>("素材组 2 链接").value).toBe("https://cdn.example.com/2.mp4");
  expect(screen.getByLabelText("素材组 3 链接")).toBeTruthy();
  const textarea = screen.getByLabelText("素材组 1 链接") as HTMLTextAreaElement;
  expect(textarea.value).toBe("https://oss.example.com/m/a.mp4\nhttps://oss.example.com/m/b.mp4");
});

// 场景：同名、等大、同一修改时间的不同文件不能共用摘要，同内容的副本仍只查一次。
test("本地秒传按文件内容区分相同元信息并去重相同字节", async () => {
  const files = ["first", "other", "first"].map((content) =>
    new File([content], "VID.mp4", { type: "video/mp4", lastModified: 1700000000000 }),
  );
  const expected = await Promise.all(files.slice(0, 2).map(async (file) => sha256Buffer(await file.arrayBuffer())));
  const requests: string[][] = [];
  fetchMock.mockImplementation((async (_url, init) => {
    const items: { sha256: string }[] = JSON.parse(String(init?.body)).items;
    requests.push(items.map((item) => item.sha256));
    return Response.json({
      items: items.map(({ sha256 }) => ({ sha256, type: "video", exists: true, fileUrl: `https://cdn.example.com/${sha256}.mp4` })),
    });
  }) as typeof fetch);
  const batch = await uploadLocalMaterials(files, "https://api.example.com");
  expect(batch.urls).toEqual(expected.map((sha) => `https://cdn.example.com/${sha}.mp4`));
  await uploadLocalMaterials([files[1]], "https://api.example.com");
  expect(requests).toEqual([expected, [expected[1]]]);
});

// 场景：预检挂起时删除目标组，迟到的成功结果不得复活已删除组或写入剩下的组。
test("删除素材组取消预检并丢弃迟到结果", async () => {
  let finish!: (response: Response) => void;
  const waiting = new Promise<Response>((resolve) => { finish = resolve; });
  let signal: AbortSignal | null = null;
  mockStoryboard(async (href, init) => {
    if (!href.endsWith("/materials/check")) throw new Error("不应发起素材上传");
    signal = init?.signal ?? null;
    return waiting;
  });
  render(<ClientOverlayWorkspace />);
  fireEvent.click(screen.getByRole("button", { name: "开启分镜排序模式" }));
  fireEvent.change(screen.getByLabelText("上传素材组 1 本地素材"), {
    target: { files: [new File(["a"], "first.mp4")] },
  });
  await waitFor(() => expect(signal).not.toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "删除素材组 1" }));
  expect(signal!.aborted).toBe(true);
  await act(async () => finish(Response.json({
    items: [{ type: "video", exists: true, fileUrl: "https://cdn.example.com/deleted.mp4" }],
  })));
  expect(screen.queryByLabelText("素材组 2 链接")).toBeNull();
  expect(screen.getByLabelText<HTMLTextAreaElement>("素材组 1 链接").value).toBe("");
  expect(screen.getByLabelText<HTMLInputElement>("素材组 1 名称").value).toBe("镜头组 2");
});

// 场景：A 报错时等待在途的 B，保留 B 的链接，C 只在手动重试时与 A 一起上传。
test("并发失败停止取新文件，按原组重试未完成的文件", async () => {
  const files = ["a", "b", "c"].map((name) => new File([name], `${name}.mp4`, { type: "video/mp4" }));
  const started: string[] = [];
  let release!: () => void;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  mockStoryboard(async (href, init) => {
    if (href.endsWith("/materials/check")) {
      const items: { sha256: string }[] = JSON.parse(String(init?.body)).items;
      return Response.json({ items: items.map(({ sha256 }) => ({ sha256, type: "video", exists: false, fileUrl: null })) });
    }
    const form = init?.body as FormData;
    const name = (form.get("file") as File).name;
    started.push(name);
    if (started.length === 1) return Response.json({ detail: "素材无效" }, { status: 422 });
    if (name === "b.mp4") await slow;
    return Response.json({
      fileUrl: `https://cdn.example.com/${name}`, type: "video", sha256: form.get("sha256"), bytes: 1, reused: false,
    }, { status: 201 });
  });
  render(<ClientOverlayWorkspace />);
  fireEvent.click(screen.getByRole("button", { name: "开启分镜排序模式" }));
  fireEvent.change(screen.getByLabelText("上传素材组 1 本地素材"), { target: { files } });
  await waitFor(() => expect(started).toEqual(["a.mp4", "b.mp4"]));
  expect(screen.queryByText(/素材无效/)).toBeNull();
  release();
  const retry = await screen.findByRole("button", { name: "重试未完成的 2 个素材" });
  expect(started).toEqual(["a.mp4", "b.mp4"]);
  const group = screen.getByLabelText<HTMLTextAreaElement>("素材组 1 链接");
  expect(group.value).toBe("https://cdn.example.com/b.mp4");
  fireEvent.click(retry);
  await screen.findByText("已处理 2 个素材：秒传复用 0 个，新上传 2 个");
  expect(started).toEqual(["a.mp4", "b.mp4", "a.mp4", "c.mp4"]);
  expect(group.value.split("\n")).toEqual(["b", "a", "c"].map((name) => `https://cdn.example.com/${name}.mp4`));
});

// 场景：单底片替换上传期间锁定底片地址、类型与单条提交按钮，避免把旧底片发往 IMS 或被并发编辑覆盖。
test("单底片上传期间阻断提交并锁定输入，上传完成后自动回填新底片", async () => {
  let releaseCheck!: (response: Response) => void;
  const checkPending = new Promise<Response>((resolve) => { releaseCheck = resolve; });
  fetchMock.mockImplementation((async (url) => {
    const href = String(url);
    if (href.endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (href.endsWith("/materials/check")) return checkPending;
    return Response.json({});
  }) as typeof fetch);

  render(<ClientOverlayWorkspace />);
  const urlInput = screen.getByLabelText(/底片素材公网直链/) as HTMLInputElement;
  fireEvent.change(urlInput, { target: { value: "https://cdn.example.com/old.mp4" } });
  const submitBtn = screen.getByRole("button", { name: "提交云端 IMS 叠加" }) as HTMLButtonElement;
  expect(submitBtn.disabled).toBe(false);

  fireEvent.change(screen.getByLabelText("上传本地底片素材"), {
    target: { files: [new File(["new-bytes"], "next.png", { type: "image/png" })] },
  });

  await waitFor(() => expect(submitBtn.disabled).toBe(true));
  expect(urlInput.disabled).toBe(true);
  expect((screen.getByRole("button", { name: "视频底片" }) as HTMLButtonElement).disabled).toBe(true);

  await act(async () => {
    releaseCheck(
      Response.json({
        items: [{ sha256: "a".repeat(64), exists: true, fileUrl: "https://cdn.example.com/next.png", type: "image" }],
      }),
    );
  });

  await waitFor(() => expect(urlInput.value).toBe("https://cdn.example.com/next.png"));
  expect(submitBtn.disabled).toBe(false);
  expect(urlInput.disabled).toBe(false);
});

// 场景：synthesizeQwenTts 提交分镜口播与音色并返回 ZOS audioUrl；工作区点击生成千问配音后自动回填 audioUrl 并展示试听播放器。
test("千问 TTS 生成分镜配音并自动回填 audioUrl 与试听控件", async () => {
  const ttsRequests: Record<string, unknown>[] = [];

  fetchMock.mockImplementation((async (url, init) => {
    const href = String(url);
    if (href.endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (href.endsWith("/api/v1/video-compositions/tts") && init?.method === "POST") {
      ttsRequests.push(JSON.parse(String(init.body)));
      return Response.json(
        {
          audioUrl: "https://oss.joyfile.net/imv/video_composition/tts/ab/abcd1234.wav",
          duration: 4.0,
          bytes: 384044,
          sha256: "a".repeat(64),
          voice: "Serena",
          reused: false,
        },
        { status: 201 },
      );
    }
    return Response.json({});
  }) as typeof fetch);

  // 直接校验 API 客户端。
  const apiRes = await synthesizeQwenTts(
    { shots: [{ text: "直接调用", durationSeconds: 2 }], voice: "Serena" },
    "https://api.example.com",
  );
  expect(apiRes.audioUrl).toBe("https://oss.joyfile.net/imv/video_composition/tts/ab/abcd1234.wav");
  expect(ttsRequests).toHaveLength(1);

  // 工作区分镜模式下选择音色并点击生成，自动回填 audioUrl 输入框并出现试听控件。
  render(<ClientOverlayWorkspace />);
  fireEvent.click(screen.getByRole("button", { name: "开启分镜排序模式" }));
  fireEvent.change(screen.getByLabelText("第 1 镜口播"), { target: { value: "鲜嫩多汁第一口" } });
  fireEvent.change(screen.getByLabelText("第 1 镜时长"), { target: { value: "1.5" } });
  fireEvent.change(screen.getByLabelText("第 2 镜口播"), { target: { value: "炭火现烤超满足" } });
  fireEvent.change(screen.getByLabelText("第 2 镜时长"), { target: { value: "2.5" } });
  fireEvent.change(screen.getByLabelText("千问配音音色"), { target: { value: "Serena" } });

  fireEvent.click(screen.getByRole("button", { name: "生成千问配音" }));

  const audioInput = screen.getByLabelText(/可选配音 HTTPS 直链/) as HTMLInputElement;
  await waitFor(() =>
    expect(audioInput.value).toBe("https://oss.joyfile.net/imv/video_composition/tts/ab/abcd1234.wav"),
  );
  expect(ttsRequests[1]).toEqual({
    voice: "Serena",
    shots: [
      { text: "鲜嫩多汁第一口", durationSeconds: 1.5 },
      { text: "炭火现烤超满足", durationSeconds: 2.5 },
    ],
  });
  const player = screen.getByLabelText("配音试听") as HTMLAudioElement;
  expect(player.getAttribute("src")).toBe("https://oss.joyfile.net/imv/video_composition/tts/ab/abcd1234.wav");
});

// 场景：生成千问配音期间禁用 audioUrl 输入与 IMS 提交按钮，防止空配音误发无声合成或被并发编辑覆盖。
test("千问配音生成期间阻断提交并锁定配音输入", async () => {
  let releaseTts!: (response: Response) => void;
  const ttsPending = new Promise<Response>((resolve) => { releaseTts = resolve; });
  fetchMock.mockImplementation((async (url, init) => {
    const href = String(url);
    if (href.endsWith("/template")) return jsonListResponse([savedTemplate()]);
    if (href.endsWith("/api/v1/video-compositions/tts") && init?.method === "POST") return ttsPending;
    return Response.json({});
  }) as typeof fetch);

  render(<ClientOverlayWorkspace />);
  fireEvent.change(screen.getByLabelText(/标题文案/), { target: { value: "测试口播内容" } });
  const submitBtn = screen.getByRole("button", { name: "提交云端 IMS 叠加" }) as HTMLButtonElement;
  const audioInput = screen.getByLabelText(/可选配音 HTTPS 直链/) as HTMLInputElement;
  expect(submitBtn.disabled).toBe(false);
  expect(audioInput.disabled).toBe(false);

  fireEvent.click(screen.getByRole("button", { name: "生成千问配音" }));
  await waitFor(() => expect(submitBtn.disabled).toBe(true));
  expect(audioInput.disabled).toBe(true);

  await act(async () => {
    releaseTts(
      Response.json(
        {
          audioUrl: "https://oss.joyfile.net/imv/video_composition/tts/cd/cdef5678.wav",
          duration: 5.0,
          bytes: 480044,
          sha256: "b".repeat(64),
          voice: "Cherry",
          reused: true,
        },
        { status: 201 },
      ),
    );
  });

  await waitFor(() =>
    expect(audioInput.value).toBe("https://oss.joyfile.net/imv/video_composition/tts/cd/cdef5678.wav"),
  );
  expect(submitBtn.disabled).toBe(false);
  expect(audioInput.disabled).toBe(false);
});
