/** 操练场分栏与滚动回归：模拟模板与合成接口，使用随包视频检查真实浏览器布局。执行 bun tests/playground-layout.browser.mjs。 */
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { jsonListResponse, savedTemplate } from "./fixtures.ts";

const server = await createServer({ server: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  await server.listen();
  const base = server.resolvedUrls.local[0];
  browser = await chromium.launch(process.env.IMV_CHROME_PATH ? { executablePath: process.env.IMV_CHROME_PATH } : { channel: "chrome" });
  const page = await browser.newPage({ viewport: { width: 1440, height: 800 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(8000);
  // 足够长的模板列表让末项位于视口外；合成只返回本地样片，不发送真实任务。
  const templates = Array.from({ length: 24 }, (_, i) => ({
    ...savedTemplate(), template_id: i === 1 ? "1ea16850-55b4-4faf-b898-1fa35889e201" : `style-${i}`, name: `模板 ${i}`,
    cover: { source: "builtin", revision: "editor-pending", publishedRevision: "", url: "" },
  }));
  const json = await jsonListResponse(templates).json();
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/template") return route.fulfill({ json });
    if (url.pathname === "/api/v1/video-compositions/playground") return route.fulfill({ json: { data: "sample" } });
    if (url.pathname === "/api/v1/video-compositions/sample") return route.fulfill({ json: {
      taskId: "sample", status: "succeeded", stage: "completed",
      result: { videoUrl: base + "preview/sample-1.mp4", durationSeconds: 10 },
    } });
    return url.href.startsWith(base) ? route.continue() : route.fulfill({ status: 404 });
  });
  await page.goto(base);
  await page.getByRole("button", { name: "操练场" }).click();
  const list = page.getByRole("radiogroup", { name: "选择模板" });
  await list.getByText("模板 0", { exact: true }).click();
  await page.getByRole("button", { name: "开始合成" }).click();
  const video = page.getByLabel("合成视频播放器");
  await page.waitForFunction(() => document.querySelector('video[aria-label="合成视频播放器"]')?.videoHeight > 0);
  await list.getByText("模板 1", { exact: true }).click();
  await page.getByText(`styleId ${templates[1].template_id}`, { exact: true }).waitFor();

  // 回归：已选模板的完整 UUID 换行后，短窗口仍能直接看到一整行选项和合成按钮。
  await page.setViewportSize({ width: 1024, height: 600 });
  assert.ok(await list.evaluate(group => {
    const viewport = group.parentElement.getBoundingClientRect();
    const row = group.firstElementChild.getBoundingClientRect();
    return row.top >= viewport.top && row.bottom <= viewport.bottom;
  }), "模板列表应至少能显示首行");
  const submit = page.getByRole("button", { name: "开始合成" });
  assert.ok(await submit.evaluate(button => {
    const rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.bottom - 2));
  }), "合成按钮底部应可点击");
  await page.setViewportSize({ width: 1440, height: 800 });

  // 拖动左侧分隔带、键盘调整右侧分隔带，保留播放器和模板选择。
  const settings = page.getByRole("complementary", { name: "合成设置" });
  const task = page.getByRole("region", { name: "合成任务" });
  const left = page.getByRole("separator", { name: "调整合成设置与视频宽度" });
  const right = page.getByRole("separator", { name: "调整视频与任务宽度" });
  const player = await video.elementHandle();
  const handle = await left.boundingBox();
  const widthBefore = (await settings.boundingBox()).width;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + 64, handle.y + handle.height / 2, { steps: 6 });
  await page.mouse.up();
  assert.ok((await settings.boundingBox()).width > widthBefore + 40);
  const taskWidth = (await task.boundingBox()).width;
  await right.press("ArrowLeft");
  await page.waitForFunction(width => document.querySelector('[aria-label="合成任务"]').getBoundingClientRect().width > width, taskWidth);
  assert.ok(await list.getByRole("radio").nth(1).isChecked());

  // 在播放器上滚动不能卷走应用；窗口变矮后，竖屏画面应随可用高度缩小。
  const main = page.getByRole("main");
  const bar = page.getByRole("banner", { name: "窗口标题栏" });
  const original = await video.boundingBox();
  for (const height of [800, 600]) {
    await page.setViewportSize({ width: 1440, height });
    await video.hover();
    await page.mouse.wheel(0, 800);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => document.documentElement.scrollHeight), height);
    assert.equal((await bar.boundingBox()).y, 0);
    const frame = await video.boundingBox();
    assert.ok(frame.y >= 0 && frame.y + frame.height <= height);
    assert.ok(Math.abs(frame.width / frame.height - 9 / 16) < 0.01);
    if (height === 600) assert.ok(frame.height < original.height);
  }

  // 滚到列表末尾并选中最后一项，视频和顶栏保持原位；窄屏只允许工作区内部滚动。
  const before = await video.boundingBox();
  await list.getByText("模板 0", { exact: true }).hover();
  await page.mouse.wheel(0, 3000);
  await page.waitForFunction(() => {
    const box = document.querySelector('[role="radiogroup"]')?.parentElement;
    return box && box.scrollTop > 0 && box.scrollTop + box.clientHeight >= box.scrollHeight - 1;
  });
  await list.getByText("模板 23", { exact: true }).click();
  await page.getByText("styleId style-23", { exact: true }).waitFor();
  assert.deepEqual(await video.boundingBox(), before);
  for (const width of [1440, 1100, 900, 1440]) {
    await page.setViewportSize({ width, height: 700 });
    assert.equal(await left.isVisible(), width >= 1024);
    assert.equal(await right.isVisible(), width >= 1280);
    assert.equal(await video.evaluate((node, original) => node === original, player), true);
    assert.equal((await main.boundingBox()).width, width);
    assert.equal(await page.evaluate(() => document.documentElement.scrollHeight), 700);
    assert.equal((await bar.boundingBox()).y, 0);
  }
  // 场景：两栏布局滚动右侧即可查询进度，左侧设置和顶栏不移动。先检查命中，避免 click 自动滚动掩盖遮挡。
  const query = task.getByRole("button", { name: "查询进度" });
  for (const width of [1024, 1100, 1200, 1279, 1280]) {
    for (const height of [600, 700, 800]) {
      await page.setViewportSize({ width, height });
      await video.hover();
      const top = (await settings.boundingBox()).y;
      await page.mouse.wheel(0, 1200);
      await page.waitForFunction(button => {
        const rect = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }, await query.elementHandle());
      if (width === 1100 && height === 700) {
        await Promise.all([page.waitForResponse("**/api/v1/video-compositions/sample"), query.click()]);
      }
      assert.equal((await settings.boundingBox()).y, top);
      assert.equal((await bar.boundingBox()).y, 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollHeight), height);
    }
  }
  console.log("PASS: 操练场分栏可调，模板列表独立滚动，顶栏固定，视频随窗口高度缩放，查询进度按钮可达。");
} finally {
  await browser?.close();
  await server.close();
}
