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
import { createComposition } from "@/features/video_composition/api";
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

// 场景：主导航点击「端侧叠加」后进入端侧透明叠加工作区并展示 3 Mbps 默认码率选项。
test("主导航切换至端侧叠加工作区", async () => {
  fetchMock.mockImplementation((async (url) => {
    if (String(url).endsWith("/template")) return jsonListResponse([savedTemplate()]);
    return Response.json({});
  }) as typeof fetch);

  render(<HomePage />);
  fireEvent.click(screen.getByRole("button", { name: "端侧叠加" }));
  await waitFor(() => expect(screen.getByText("端侧透明叠加与云端协同合成")).toBeTruthy());
  expect(screen.getByRole("button", { name: "3 Mbps (推荐·高清描边)" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "提交云端 IMS 叠加" })).toBeTruthy();
});
