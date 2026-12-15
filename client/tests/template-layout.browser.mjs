/** 模板编辑布局回归：用随包视频和临时草稿验证分隔线，隔离 API 与外部 SDK。执行 bun tests/template-layout.browser.mjs。 */
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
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
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/template") return route.fulfill({ json });
    if (url.pathname.endsWith("/sprites")) return route.fulfill({ contentType: "application/x-protobuf", body: Buffer.alloc(0) });
    return url.href.startsWith(base) ? route.continue() : route.abort();
  });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(base);
  await page.getByRole("button", { name: "开始创作" }).click();
  await page.getByLabel("模板名称", { exact: true }).fill("布局测试");
  await page.getByRole("button", { name: "进入编辑" }).click();
  // 加载提示在视频就绪后让出空间，等布局稳定再测量拖动增量。
  await page.getByText("基础视频已就绪，点击播放查看效果").waitFor({ state: "attached" });
  const divider = page.getByRole("separator", { name: "调整预览与时间轴高度" });
  const assets = page.locator(".template-workspace-assets");
  const tracks = page.locator(".template-workspace-tracks");
  const inspector = page.locator(".template-workspace-inspector");
  const canvas = page.locator(".template-preview-canvas");

  // 场景：分隔线下移时预览和参数同时增高，素材栏保持不动，时间轴横跨两栏。
  const left = await assets.boundingBox();
  const before = await tracks.boundingBox();
  const video = await canvas.boundingBox();
  const handle = await divider.boundingBox();
  const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 100, { steps: 10 });
  await page.mouse.up();
  await page.waitForFunction(height => document.querySelector(".template-workspace-tracks").clientHeight < height - 95, before.height);
  // 分栏先完成布局，画布随后按容器高度缩放。
  await page.waitForFunction(height => document.querySelector(".template-preview-canvas").clientHeight > height + 95, video.height);
  const after = await tracks.boundingBox();
  const right = await inspector.boundingBox();
  const resized = await canvas.boundingBox();
  assert.ok(Math.abs(before.height - after.height - 100) < 2);
  assert.ok(Math.abs(resized.height - video.height - 100) < 2, JSON.stringify({ video, resized }));
  assert.ok(Math.abs(resized.width / resized.height - 9 / 16) < 0.01);
  assert.ok(Math.abs(right.y + right.height + handle.height - after.y) < 2);
  assert.ok(Math.abs(right.x + right.width - after.x - after.width) < 2);
  assert.deepEqual(await assets.boundingBox(), left);

  // 场景：键盘可反向扩大时间轴，窄屏改为纵向排列，回到桌面后仍能调整。
  await divider.focus();
  await divider.press("ArrowUp");
  await page.waitForFunction(height => document.querySelector(".template-workspace-tracks").clientHeight > height + 1, after.height);
  const adjusted = await tracks.boundingBox();
  const ratio = adjusted.height / (adjusted.height + (await inspector.boundingBox()).height);
  await page.setViewportSize({ width: 900, height: 720 });
  await divider.waitFor({ state: "hidden" });
  assert.ok((await tracks.boundingBox()).y < (await inspector.boundingBox()).y);
  await page.setViewportSize({ width: 1280, height: 720 });
  await divider.waitFor();
  await tracks.waitFor({ state: "visible" });
  const restored = await tracks.boundingBox();
  const restoredRatio = restored.height / (restored.height + (await inspector.boundingBox()).height);
  assert.ok(Math.abs(restoredRatio - ratio) < 0.01, JSON.stringify({ adjusted, restored }));
  await divider.focus();
  await divider.press("ArrowDown");
  await page.waitForFunction(height => document.querySelector(".template-workspace-tracks").clientHeight < height - 1, restored.height);
  assert.equal(await page.evaluate(() => document.documentElement.scrollHeight), 720);
  assert.deepEqual(errors, []);
  console.log("PASS: 模板预览与时间轴高度可调，视频保持比例，素材栏固定，窄屏顺序正确。");
} finally {
  await browser?.close();
  await server.close();
}
