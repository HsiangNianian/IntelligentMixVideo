/** 端侧透明叠加配置与提交行为测试：验证 3 Mbps VP9 默认码率、arraybuffer 内存输出及 overlayUrl 合成契约；执行 bun run test client-overlay.test.tsx。 */
import { expect, test } from "bun:test";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  resolveTrackFrame,
  selectActiveRemotionTracks,
  type LoadedCloudTrack,
} from "@/features/client_overlay/cloudSpriteLoader";
import { loadOverlayState, saveOverlayState } from "@/features/client_overlay/overlayState";
import { ClientOverlayWorkspace, mergeTaskStatus } from "@/features/client_overlay/ClientOverlayWorkspace";
import { createComposition } from "@/features/video_composition/api";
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

// 场景：仅移动端（Android/iOS 含 iPadOS）及开发调试模式（DEV / IMV_DEBUG=true）显示「端侧叠加」入口，桌面正式版隐藏。
test("端侧叠加入口按移动端与开发调试模式控制可见性，正式桌面端隐藏", async () => {
  expect(isClientOverlayEnabled({ dev: false, imvDebug: "", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 0 })).toBe(false);
  expect(isClientOverlayEnabled({ dev: false, imvDebug: "false", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", platform: "Win32", maxTouchPoints: 0 })).toBe(false);
  expect(isClientOverlayEnabled({ dev: false, imvDebug: "", userAgent: "Mozilla/5.0 (Linux; Android 15; PLU110)", platform: "Linux armv8l", maxTouchPoints: 5 })).toBe(true);
  expect(isClientOverlayEnabled({ dev: false, imvDebug: "", userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", platform: "iPhone", maxTouchPoints: 5 })).toBe(true);
  expect(isClientOverlayEnabled({ dev: false, imvDebug: "", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 5 })).toBe(true);
  expect(isClientOverlayEnabled({ dev: false, imvDebug: "true", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 0 })).toBe(true);
  expect(isClientOverlayEnabled({ dev: true, imvDebug: "", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", platform: "Win32", maxTouchPoints: 0 })).toBe(true);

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
      if (postCount === 1) throw new Error("网络超时");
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

  // 第一次提交网络失败，重试第二次必须复用同一个 requestId。
  fireEvent.click(screen.getByRole("button", { name: "提交云端 IMS 叠加" }));
  await waitFor(() => expect(screen.getByText("网络超时")).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: "提交云端 IMS 叠加" }));

  // 第二次 POST 成功但首次 GET 失败，taskId 仍立即显示在界面上。
  await waitFor(() => expect(screen.getByText(/任务 22222222-2222-4222-8222-222222222222/)).toBeTruthy());
  expect(postBodies).toHaveLength(2);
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
