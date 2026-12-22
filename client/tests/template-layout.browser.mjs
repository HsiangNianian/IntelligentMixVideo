/** 模板编辑布局回归：用随包视频和临时草稿验证自绘顶栏、全屏切换、分隔线与 AI 气泡字拖动，隔离 API 与外部 SDK。执行 bun tests/template-layout.browser.mjs。 */
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { create, toBinary } from "@bufbuild/protobuf";
import { ListSpritesResponseSchema, SpriteKind } from "../src/generated/imv/sprite/v1/sprite_pb.ts";
import { createServer } from "vite";
import { jsonListResponse } from "./fixtures.ts";

const server = await createServer({ server: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  await server.listen();
  const base = server.resolvedUrls.local[0];
  browser = await chromium.launch(process.env.IMV_CHROME_PATH ? { executablePath: process.env.IMV_CHROME_PATH } : { channel: "chrome" });
  const page = await browser.newPage({ viewport: { width: 1440, height: 884 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(10000);
  const json = await jsonListResponse([]).json();
  // 固定三秒的本地字效，只测试编辑和拖动，禁止从真实服务读取播放器包。
  const sprites = toBinary(ListSpritesResponseSchema, create(ListSpritesResponseSchema, { sprites: [{
    spriteId: "test-title", name: "测试标题", kind: SpriteKind.TEXT, previewUrl: "/api/sprites/test-title/preview",
    canvas: { width: 1080, height: 1920, fps: 30, previewFrames: 90 },
    contentBox: { x: 90, y: 760, width: 900, height: 400 },
  }] }));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/template") return route.fulfill({ json });
    if (url.pathname.endsWith("/sprites")) return route.fulfill({ contentType: "application/x-protobuf", body: Buffer.from(sprites) });
    return url.href.startsWith(base) ? route.continue() : route.abort();
  });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  // 场景：内置服务尚未返回时跳过动画，真实鼠标点击仍能把关闭请求送到窗口。
  await page.addInitScript(() => {
    if (location.search !== "?startup") return;
    window.isTauri = true;
    window.commands = [];
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" } },
      transformCallback: () => 0,
      invoke: async command => {
        window.commands.push(command);
        if (command === "start_backend") return new Promise(() => {});
        if (command === "local_settings") return {};
      },
    };
  });
  await page.goto(base + "?startup");
  await page.waitForFunction(() => window.commands.includes("start_backend"));
  await page.getByRole("button", { name: /开场动画/ }).click();
  await page.getByText(/第一次运行需要初始化数据库/).waitFor();
  await page.getByRole("button", { name: "关闭窗口" }).click({ timeout: 2000 });
  assert.ok(await page.evaluate(() => window.commands.includes("plugin:window|close")));
  await page.goto(base);
  // 场景：顶栏随应用主题切换。
  const nav = page.getByRole("navigation", { name: "主导航" });
  const bar = page.getByRole("banner", { name: "窗口标题栏" });
  const color = () => bar.evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished));
    return getComputedStyle(el).backgroundColor;
  });
  const dark = await color();
  const theme = nav.getByRole("button", { name: "主题", exact: true });
  await theme.click();
  assert.notEqual(await color(), dark);
  await theme.click();
  assert.equal(await color(), dark);
  await page.getByRole("button", { name: "开始创作" }).click();
  await page.getByLabel("模板名称", { exact: true }).fill("布局测试");
  await page.getByRole("button", { name: "进入编辑" }).click();
  // 加载提示在视频就绪后让出空间，等布局稳定再测量拖动增量。
  await page.getByText("基础视频已就绪，点击播放查看效果").waitFor({ state: "attached" });
  assert.equal((await page.locator("main").first().boundingBox()).width, page.viewportSize().width);
  const divider = page.getByRole("separator", { name: "调整预览与时间轴高度" });
  const assets = page.locator(".template-workspace-assets");
  const tracks = page.locator(".template-workspace-tracks");
  const inspector = page.locator(".template-workspace-inspector");
  const canvas = page.locator(".template-preview-canvas");

  // 同一个按钮能退出全屏，双击画面和 Esc 后按钮也要跟随实际全屏状态。
  const enter = canvas.getByRole("button", { name: "全屏预览" });
  const exit = canvas.getByRole("button", { name: "退出全屏" });
  const picture = canvas.locator(".template-preview-frame");
  // 双击对象只选中标题。全屏下仍能用同一个播放器播放、暂停和定位。
  const title = picture.getByRole("button", { name: "选择中文标题" });
  await title.dblclick();
  assert.equal(await title.getAttribute("aria-pressed"), "true");
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
  await enter.click();
  await exit.waitFor();
  const progress = canvas.getByLabel("预览进度");
  await canvas.getByRole("button", { name: "播放", exact: true }).click();
  await page.waitForFunction(() => Number(document.querySelector('[aria-label="预览进度"]').value) > 0);
  await canvas.getByRole("button", { name: "暂停", exact: true }).click();
  await progress.press("Home");
  await page.waitForSelector(".template-preview-canvas[data-cover-time='0']");
  await progress.press("ArrowRight");
  await page.waitForSelector(".template-preview-canvas[data-cover-time='0.1']");
  await exit.click();
  await enter.waitFor();
  assert.equal(await page.getByLabel("预览进度").inputValue(), "0.1");
  assert.equal(await page.evaluate(() => document.fullscreenElement), null);
  await picture.dblclick();
  await exit.waitFor();
  await picture.dblclick();
  await enter.waitFor();
  await enter.click();
  await exit.waitFor();
  await page.keyboard.press("Escape");
  await enter.waitFor();
  assert.equal(await page.evaluate(() => document.fullscreenElement), null);

  // 同一次点击中，等 React 发起请求后立刻发送 Esc，此时浏览器还没完成进入全屏。
  await page.evaluate(() => {
    window.fullscreenChanges = 0;
    document.addEventListener("fullscreenchange", () => window.fullscreenChanges++);
    document.addEventListener("click", () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })), { once: true });
  });
  await enter.click();
  await page.waitForFunction(() => window.fullscreenChanges >= 2 && !document.fullscreenElement);
  await enter.waitFor();

  // 场景：三个视频并排在一条加高的轨道中，与上方的文字轨道分别对齐，缩略图不会挤成细条。
  const frame = await tracks.locator(".template-timeline-video-clip img").first().boundingBox();
  const videos = await tracks.locator(".template-timeline-video-clip").evaluateAll(clips => clips.map(clip => clip.getBoundingClientRect().toJSON()));
  assert.equal(videos.length, 3);
  const text = await tracks.locator(".template-timeline-clip").first().boundingBox();
  assert.ok(videos.every(video => video.y === videos[0].y && video.height > 2 * text.height));
  assert.ok(Math.abs(videos[0].x - text.x) < 1 && Math.abs(videos[2].right - text.x - text.width) < 1);
  assert.ok(frame.width >= frame.height / 2);

  // 场景：分隔线拖到底时仍保留完整的视频行，右上两栏同步增高，左栏不动。
  const left = await assets.boundingBox();
  const before = await tracks.boundingBox();
  const video = await canvas.boundingBox();
  const handle = await divider.boundingBox();
  const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 100, { steps: 10 });
  await page.mouse.up();
  await page.waitForFunction(height => document.querySelector(".template-workspace-tracks").clientHeight < height, before.height);
  await page.waitForFunction(height => document.querySelector(".template-preview-canvas").clientHeight > height, video.height);
  const after = await tracks.boundingBox();
  const right = await inspector.boundingBox();
  const resized = await canvas.boundingBox();
  const delta = before.height - after.height;
  assert.ok(delta > 0 && delta < 100);
  assert.ok(Math.abs(resized.height - video.height - delta) < 2);
  const clip = await tracks.locator(".template-timeline-video-clip").first().boundingBox();
  assert.ok(clip.y >= after.y && clip.y + clip.height <= after.y + after.height);
  assert.ok(Math.abs(resized.width / resized.height - 9 / 16) < 0.01);
  assert.ok(Math.abs(right.y + right.height + handle.height - after.y) < 2);
  assert.ok(Math.abs(right.x + right.width - after.x - after.width) < 2);
  assert.deepEqual(await assets.boundingBox(), left);

  // 场景：键盘可反向扩大时间轴，窄屏改为纵向排列，回到桌面后仍能调整。
  await divider.focus();
  await divider.press("ArrowUp");
  await divider.press("ArrowUp");
  await page.waitForFunction(height => document.querySelector(".template-workspace-tracks").clientHeight > height + 1, after.height);
  const adjusted = await tracks.boundingBox();
  const ratio = adjusted.height / (adjusted.height + (await inspector.boundingBox()).height);
  await page.setViewportSize({ width: 900, height: 720 });
  await divider.waitFor({ state: "hidden" });
  // 窄屏重排可能跨帧移动整组面板，等素材栏移到底部后在同一帧核对三个区域。
  await page.waitForFunction(() => {
    const tracks = document.querySelector(".template-workspace-tracks").getBoundingClientRect();
    const inspector = document.querySelector(".template-workspace-inspector").getBoundingClientRect();
    const assets = document.querySelector(".template-workspace-assets").getBoundingClientRect();
    return tracks.bottom <= inspector.top && inspector.bottom <= assets.top;
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  await divider.waitFor();
  await tracks.waitFor({ state: "visible" });
  const restored = await tracks.boundingBox();
  const restoredRatio = restored.height / (restored.height + (await inspector.boundingBox()).height);
  assert.ok(Math.abs(restoredRatio - ratio) < 0.01, JSON.stringify({ adjusted, restored }));
  await divider.focus();
  await divider.press("ArrowDown");
  await page.waitForFunction(height => document.querySelector(".template-workspace-tracks").clientHeight < height - 1, restored.height);
  // 场景：新增气泡后允许滚动上方轨道，下拉到极限仍能看到完整的底部视频。
  await page.getByRole("radio", { name: "气泡", exact: true }).click();
  await page.getByRole("button", { name: /^应用气泡：/ }).first().click();
  await tracks.locator(".template-timeline-label[data-object=bubble]").waitFor();
  await divider.press("End");
  await page.waitForFunction(() => {
    const panel = document.querySelector(".template-workspace-tracks");
    return panel.scrollHeight > panel.clientHeight;
  });
  const panel = await tracks.boundingBox();
  const last = await tracks.locator(".template-timeline-video-clip").last().boundingBox();
  assert.ok(last.y >= panel.y && last.y + last.height <= panel.y + panel.height);
  assert.equal(await page.evaluate(() => document.documentElement.scrollHeight), 720);
  // 场景：基础视频的降级提示占用高度时，压低窗口和调整时间轴都不能挤掉画布。
  await page.getByText(/已切换基础视频预览/).waitFor();
  for (const height of [800, 600, 440]) {
    await page.setViewportSize({ width: 1280, height });
    await page.waitForFunction(h => document.documentElement.scrollHeight === h, height);
    for (const key of ["Home", "End"]) {
      await divider.press(key);
      // 等容器查询应用新的分栏高度，再检查画布比例。
      await page.waitForFunction(() => {
        const monitor = document.querySelector(".template-preview-monitor").getBoundingClientRect();
        const frame = document.querySelector(".template-preview-canvas").getBoundingClientRect();
        return frame.height >= 90 && frame.top >= monitor.top - 1 && frame.bottom <= monitor.bottom + 1;
      });
      const box = await canvas.boundingBox();
      assert.ok(Math.abs(box.width / box.height - 9 / 16) < 0.01, JSON.stringify(box));
    }
  }
  await page.getByRole("button", { name: "重试 IMS 预览" }).click({ trial: true });

  // 从游标处插入气泡字。拖动画布改位置，时间条中间改起点，右边缘改时长，结果同步到设置面板。
  await page.setViewportSize({ width: 1440, height: 960 });
  await divider.press("Home");
  await page.getByLabel("预览进度").fill("3");
  await page.getByRole("tab", { name: "AI 资产" }).click();
  // 同一字效重叠两次，选中的新气泡仍须能直接拖动。
  const insert = page.getByRole("button", { name: "加为气泡字：测试标题" });
  await insert.click();
  await insert.click();
  await page.getByLabel("固定文字", { exact: true }).fill("限时活动");
  /** 按元素中心模拟一次完整的横向拖动，终点落在轨道内部。 */
  async function drag(locator, distance) {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    const center = box.x + box.width / 2;
    await page.mouse.move(center, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(center + distance, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
  }
  await drag(page.getByRole("slider", { name: "拖动调整位置：测试标题" }), 12);
  assert.ok(Number(await page.getByRole("spinbutton", { name: "水平位置 %", exact: true }).inputValue()) > 50);
  await page.getByRole("tab", { name: "时间设置" }).click();
  const start = page.getByLabel("开始时间 / 秒"), length = page.getByLabel("持续时间 / 秒");
  assert.equal(await start.inputValue(), "3");
  const bubbleBar = tracks.locator(".timeline-editor-action-movable").filter({ hasText: "限时活动" });
  await drag(bubbleBar, 65);
  await page.waitForFunction(input => Number(input.value) > 3, await start.elementHandle());
  const moved = await start.inputValue();
  assert.equal(await length.inputValue(), "3");
  // 拖动提交一次历史。撤销和重做只移动当前气泡，保留之前输入的文字和画面位置。
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  assert.equal(await start.inputValue(), "3");
  await page.getByRole("button", { name: "重做", exact: true }).click();
  assert.equal(await start.inputValue(), moved);
  await drag(bubbleBar.locator(".timeline-editor-action-right-stretch"), 45);
  assert.ok(Number(await length.inputValue()) > 3);
  assert.equal(await start.inputValue(), moved);
  await drag(bubbleBar.locator(".timeline-editor-action-left-stretch"), -24);
  assert.ok(Number(await start.inputValue()) < Number(moved));
  const at = Number(await page.getByLabel("预览进度").inputValue());
  const first = Number(await start.inputValue());
  assert.ok(at >= first && at < first + Number(await length.inputValue()));
  assert.deepEqual(errors, []);
  console.log("PASS: 模板预览与时间轴高度可调，视频保持比例，素材栏固定，窄屏顺序正确，AI 气泡字可拖动和调整起止时间。");
} finally {
  await browser?.close();
  await server.close();
}
