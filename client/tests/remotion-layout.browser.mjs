/**
 * 浏览器布局回归：模拟 API（创建、SSE 事件与送达确认）和 iframe 协议，验证行数选择、真实 CSS、指针/键盘分栏与窄屏交互；
 * 会话历史与模型窗口在浏览器 IndexedDB 中，验证先落盘再 ACK、刷新后原样回传窗口与图片字节。执行 bun run test:remotion-browser。
 */
import { chromium } from "playwright-core";
import { remotionVersion } from "./remotion-fixtures.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const screenshots = mkdtempSync(join(tmpdir(), "imv-remotion-browser-"));
const url = process.env.IMV_BROWSER_URL || "http://127.0.0.1:1421";
const versions = [
  remotionVersion("version-1"),
  remotionVersion("version-2", {
    text: "让灵感发光",
    size: 96,
    color: "#F2CF78",
  }),
];
versions[1].spec.name = "让灵感发光";
// 此夹具仅测试父页面与 iframe 协议；不宣称模拟内容验证了 Remotion 播放或媒体解码。
const preview = `<html><style>html,body{margin:0;height:100%;background:#182238;color:#f2cf78;font-family:sans-serif}body{display:grid;place-items:center}p{font-size:20px}</style><p id="text"></p><script>
const channel=location.hash.slice(1);addEventListener('message',event=>{const data=event.data;if(event.source!==parent||data.channel!==channel||data.type!=='imv-preview-update')return;document.getElementById('text').textContent=data.values.text;parent.postMessage({type:'imv-preview-rendered',channel,requestId:data.requestId},'*')});parent.postMessage({type:'imv-preview-ready',channel},'*');
</script></html>`;
const browser = await chromium.launch({
  ...(process.env.IMV_CHROME_PATH
    ? { executablePath: process.env.IMV_CHROME_PATH }
    : { channel: "chrome" }),
  headless: true,
});
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  const page = await context.newPage();
  // 主页读取也使用离线夹具，不连接用户真实后端。
  await page.route("**/api/**", (route) => route.fulfill({ status: 404 }));
  await page.route("**/api/sprites", (route) => route.fulfill({ contentType: "application/x-protobuf", body: Buffer.alloc(0) }));
  await page.route("**/api/sprites/stream", (route) => route.fulfill({ contentType: "text/event-stream", body: "event: ping\ndata: {}\n\n" }));
  await page.route("**/template", (route) => route.fulfill({ status: 503 }));
  const errors = [];
  let deleted = false;
  let creates = 0;
  let diagnosticRequests = 0;
  let imageFetches = 0;
  const imageBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==";
  const imageBytes = Buffer.from(imageBase64, "base64");
  page.on("pageerror", (e) => errors.push(e.message));
  const loopRounds = [
    { layer: "outer", turn: 1, calls: [], error_code: "MODEL_CONTRACT_FAILED" },
    { layer: "executor", turn: 2, calls: [{ tool: "sprite.compose", status: "fail", error_code: "COMPOSITION_FAILED", message: "组合生成失败。", detail: "Sprite bundler unavailable", arguments: '{"draft_id":"d1"}' }] },
  ];
  const jobs = versions.map((v, i) => ({
    id: `job-${i + 1}`,
    project_id: "work-1",
    status: "succeeded",
    result_version_id: v.id,
    questions: [],
    message: null,
    parameters: null,
    created_at: "2026-09-17T06:00:00Z",
    updated_at: "2026-09-17T06:01:00Z",
  }));
  const checkpoints = jobs.map((job, i) => ({
    image_ids: ["image-1"], request: { description: "原始请求", images: [{ asset_id: "image-1" }] },
    input: { mode: "edit", instruction: "调整", checkpoint: null },
    work_id: job.project_id, job_id: job.id, state: `[[{"role": "user", "content": "保留  原文 ${i + 1}"}]]`,
  }));
  /** 直接读真实 IndexedDB 的会话行，确认 ACK 时窗口已提交，而不是只存在组件内存里。 */
  const storedContext = () => page.evaluate(() => new Promise((resolve, reject) => {
    const opening = indexedDB.open("imv-remotion-sessions");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const transaction = db.transaction("works", "readonly");
      const request = transaction.objectStore("works").getAll();
      transaction.oncomplete = () => {
        db.close();
        resolve(request.result.find((row) => row.id === "work-1")?.data.context);
      };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  }));
  /** 读取持久图片验证 ACK 和刷新后的实际字节，不依赖组件内存。 */
  const storedImage = () => page.evaluate(async () => {
    const local = await import("/src/features/remotion_templates/localSessions.ts");
    return Array.from(await local.storage().image(local.server(), "image-1") ?? []);
  });
  /** 一条用户或助手消息事件的载荷。 */
  const message = (n, job, role, text) => ({ id: `m${n}`, sequence: n, job_id: job.id, role, text, created_at: job.updated_at });
  // 会话历史只在客户端本地：浏览器版本地库在 IndexedDB 里，由创建作品后 SSE 送达的事件写入（两轮成功任务、四条消息与循环记录）。
  const history = [
    ["message.created", { ...message(1, jobs[0], "user", "做一个简洁的居中标题，淡入出现。"), image_asset_ids: ["image-1"] }],
    ["job.updated", { ...jobs[0], context: checkpoints[0] }],
    ...loopRounds.map((round) => ["job.round", { job_id: "job-1", round }]),
    ["version.ready", { version_id: "version-1", job_id: "job-1" }],
    ["message.created", message(2, jobs[0], "assistant", "标题已完成。可以预览效果，或者继续调整。")],
    ["message.created", message(3, jobs[1], "user", "改成「让灵感发光」，暖金色，加一条下划线。")],
    ["job.updated", { ...jobs[1], context: checkpoints[1] }],
    ...loopRounds.map((round) => ["job.round", { job_id: "job-2", round }]),
    ["version.ready", { version_id: "version-2", job_id: "job-2" }],
    ["message.created", { ...message(4, jobs[1], "assistant", "已更新暖金色标题和下划线，保留淡入动画。"),
      suggestions: ["把关键词放大并加一圈白色描边保留原来阴影"] }],
  ].map(([type, data], index) => ({ id: index + 1, work_id: "work-1", created_at: "2026-09-17T06:01:00Z", type, data }));
  await page.route("**/api/templates/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace("/api/templates", "");
    /** 返回确定的公开数据，仅允许本测试明确执行的创建、送达确认与会话删除，不连接真实服务。 */
    const json = (body) => route.fulfill({ json: body });
    if (req.method() === "DELETE" && path === "/works/work-1") {
      deleted = true;
      return route.fulfill({ status: 204 });
    }
    if (req.method() === "POST" && path === "/works") {
      creates++;
      deleted = false;
      return json({
        work: { id: "work-1", current_version_id: null, created_at: "2026-09-17T06:00:00Z", request: { description: "温暖的电影标题" } },
        job: { ...jobs[0], status: "running", result_version_id: null },
      });
    }
    if (req.method() === "POST" && path === "/works/work-1/ack") {
      if (req.postDataJSON().cursor >= history.length) {
        assert.deepEqual(await storedContext(), checkpoints[1]);
        assert.deepEqual(await storedImage(), [...imageBytes]);
      }
      return route.fulfill({ status: 204 });
    }
    if (req.method() === "POST" && path === "/works/work-1/messages") {
      assert.deepEqual(req.postDataJSON(), { instruction: "缓存验证", context: checkpoints[1], assets: [{ id: "image-1", data: imageBase64 }] });
      return json(jobs[1]);
    }
    assert.equal(req.method(), "GET", `${req.method()} ${path}`);
    if (path === "/assets/image-1") {
      imageFetches++;
      assert(req.headers()["x-imv-device"]);
      return route.fulfill({ contentType: "image/png", body: imageBytes });
    }
    if (path === "/capabilities") return json({ models_configured: true });
    // 新建后本地任务仍为 running，会话恢复会先核对一次任务；返回进行中，后续状态由 SSE 事件推进。
    if (path === "/jobs/job-1") return json({ ...jobs[0], status: "running", result_version_id: null });
    if (path.endsWith("/events")) return json([]);
    if (path.endsWith("/stream")) {
      const after = Number(url.searchParams.get("after"));
      return route.fulfill({
        contentType: "text/event-stream",
        body: ": connected\n\n" + history
          .filter((event) => event.id > after)
          .map((event) => `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
          .join(""),
      });
    }
    if (path.endsWith("/versions")) return json(versions);
    if (/\/versions\/[^/]+$/.test(path))
      return json(versions.find((v) => path.endsWith(v.id)));
    if (path.endsWith("/diagnostics")) {
      diagnosticRequests++;
      return json({ passed: false, diagnostics: [
        { source: "lsp", severity: "error", file: "Export.tsx", code: "2322", message: "导出类型不匹配", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
        { source: "lsp", severity: "error", file: "contract.tsx", code: "2322", message: "调用点类型不匹配", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
      ] });
    }
    if (path.endsWith("Export.tsx"))
      return route.fulfill({
        contentType: "text/plain",
        body: `export default function Template() { return '${path.includes("version-1") ? "今日灵感" : "让灵感发光"}'; }`,
      });
    if (path.endsWith("/preview"))
      return route.fulfill({ contentType: "text/html", body: preview });
    return route.fulfill({ status: 404 });
  });
  /** 从空白聊天发送首条消息创建作品，等 SSE 把历史写入浏览器本地库并恢复到最新版本。 */
  async function createWork() {
    await page.getByLabel("字效描述").fill("做一个简洁的居中标题，淡入出现。");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByRole("button", { name: "预览 V2", exact: true }).waitFor();
  }
  await page.goto(url);
  await page.getByRole("button", { name: "AI 字效", exact: true }).click();
  // 行数浮层使用真实指针和键盘交互，浅/深色与窄屏均完整显示；不连接生成服务。
  await page.getByRole("button", { name: "选择行数", exact: true }).click();
  const lineSlider = page.getByRole("slider", { name: "字效行数", exact: true });
  // 截图等待浮层入场动画稳定，再按轨道的实际位置拖动。
  await page.getByLabel("行数选择", { exact: true }).screenshot({ path: join(screenshots, "imv-line-count-auto.png") });
  const lineTrack = page.locator('[aria-label="行数选择"] [data-slot="slider-track"]');
  const trackBox = await lineTrack.boundingBox();
  const thumbBox = await lineSlider.boundingBox();
  await page.mouse.move(thumbBox.x + thumbBox.width / 2, thumbBox.y + thumbBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(trackBox.x + trackBox.width * 0.75, trackBox.y + trackBox.height / 2, { steps: 8 });
  await page.mouse.up();
  assert.equal(await lineSlider.getAttribute("aria-valuetext"), "3 行");
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  await page.getByLabel("行数选择", { exact: true }).screenshot({ path: join(screenshots, "imv-line-count-light.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  const linePopover = page.getByLabel("行数选择", { exact: true });
  await page.waitForFunction(() => {
    const box = document.querySelector('[aria-label="行数选择"]')?.getBoundingClientRect();
    return box && box.x >= 0 && box.right <= innerWidth && box.y >= 0 && box.bottom <= innerHeight;
  });
  await linePopover.screenshot({ path: join(screenshots, "imv-line-count-narrow.png") });
  await lineSlider.press("Escape");
  await page.getByRole("switch", { name: "双语字幕", exact: true }).click();
  await page.getByRole("button", { name: "选择行数", exact: true }).click();
  assert.equal(await lineSlider.getAttribute("aria-valuetext"), "4 行");
  assert.equal(await linePopover.getByRole("button", { name: /^[13] 行$/ }).count(), 0);
  await lineSlider.press("ArrowLeft");
  assert.equal(await lineSlider.getAttribute("aria-valuetext"), "2 行");
  await lineSlider.press("End");
  assert.equal(await lineSlider.getAttribute("aria-valuetext"), "4 行");
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await linePopover.screenshot({ path: join(screenshots, "imv-line-count-dark.png") });
  await page.getByRole("button", { name: "重置为自动", exact: true }).click();
  assert.equal(await lineSlider.getAttribute("aria-valuetext"), "自动");
  await lineSlider.press("Escape");
  await page.getByRole("switch", { name: "双语字幕", exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await createWork();
  // 首帧完成前不请求诊断，等待可编辑的 V2 到位再展开代码。
  await page.getByLabel("字号", { exact: true }).and(page.locator(":enabled")).waitFor();
  // 在真实浏览器验证诊断定位和折叠缓存；不执行生成的 TSX。
  const codeToggle = page.getByRole("button", { name: "展开 V2 代码", exact: true });
  await codeToggle.click();
  await page.getByLabel("第 1 行：error", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "contract.tsx" }).filter({ hasText: "调用点类型不匹配" }).count(), 0);
  await page.getByRole("button", { name: "Export.tsx" }).filter({ hasText: "导出类型不匹配" }).click();
  assert.equal(await page.locator('[data-line="1"]:focus').count(), 1);
  await codeToggle.click();
  await codeToggle.click();
  assert.equal(diagnosticRequests, 1);
  await page.screenshot({ path: join(screenshots, "imv-audit-diagnostics.png"), fullPage: true });
  await codeToggle.click();
  // 历史消息、任务栏与版本卡片异步恢复后，底部代码操作仍须可见。
  await page.waitForFunction(() => {
    const log = document.querySelector('[role="log"]');
    return log.scrollHeight - log.scrollTop - log.clientHeight <= 24;
  });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollHeight <= innerHeight + 4,
    ),
  );
  await page.screenshot({
    path: join(screenshots, "imv-remotion-desktop.png"),
    fullPage: true,
  });
  // 在真实浏览器验证失败轮次文案，不执行生成的 TSX。
  const rounds = page.getByRole("region", { name: "循环记录", exact: true }).last();
  await rounds.getByRole("button", { name: /循环记录 · 2 轮/ }).click();
  await rounds.getByRole("button", { name: /任务循环 第 1 轮/ }).click();
  await rounds.getByText("模型响应格式无效，本轮未调用工具。").waitFor();
  await rounds.getByRole("button", { name: /执行循环 第 2 轮/ }).click();
  // 调用行显示工具名、错误码与参数摘要；点开后原始 tool call 带错误码与工具的真实错误。
  const compose = rounds.getByRole("button", { name: /sprite\.compose ✗ COMPOSITION_FAILED/ });
  await compose.waitFor();
  assert((await compose.textContent()).includes("draft_id=d1"));
  await compose.click();
  await rounds.getByText(/COMPOSITION_FAILED：组合生成失败。：Sprite bundler unavailable/).waitFor();
  await page.screenshot({ path: join(screenshots, "imv-audit-rounds.png"), fullPage: true });
  await rounds.getByRole("button", { name: /循环记录 · 2 轮/ }).click();
  // 桌面历史在当前会话栏内展开；删除先确认，取消不影响当前播放器或历史选择。
  assert.equal(await page.locator('#chat #effects-history').count(), 1);
  assert.equal(await page.getByText("描述想法，预览字效，保留每一次灵感。").count(), 0);
  await page.getByRole("button", { name: "展开历史" }).click();
  assert.ok(await page.getByRole("complementary", { name: "字效历史会话" }).isVisible());
  await page.getByRole("button", { name: "删除聊天", exact: true }).click();
  await page.getByRole("dialog").waitFor();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(deleted, false);
  await page.getByRole("button", { name: "收起历史栏" }).click();
  assert.equal(await page.getByRole("complementary", { name: "字效历史会话" }).isVisible(), false);
  // 宽屏历史成为聊天内的一列，收起仍须真实隐藏，重新打开不能遮住或撑出聊天区域。
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.getByRole("button", { name: "展开历史" }).click();
  const historyBox = await page.locator("#effects-history").boundingBox();
  const chatBox = await page.locator("#chat").boundingBox();
  assert.ok(historyBox.x >= chatBox.x && historyBox.x + historyBox.width < chatBox.x + chatBox.width);
  await page.getByRole("button", { name: "收起历史栏" }).click();
  assert.equal(await page.getByRole("complementary", { name: "字效历史会话" }).isVisible(), false);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const frame = page.locator('iframe[title="Remotion 字效播放器"]');
  const rect = await frame.boundingBox();
  // iframe 与外框保持成功版本的真实画布比例；外框完整落在预览区内。
  assert(Math.abs(rect.width / rect.height - versions[1].spec.composition.width / versions[1].spec.composition.height) < 0.01);
  const frameParent = await frame.locator("..").boundingBox();
  assert(Math.abs(rect.width - frameParent.width) <= 2);
  assert(Math.abs(rect.height - frameParent.height) <= 2);
  const handle = page.getByRole("separator", { name: "调整聊天与预览宽度" });

  const before = await page
    .locator('[data-slot="resizable-panel"]')
    .first()
    .boundingBox();
  const box = await handle.boundingBox();
  assert.equal(box.width, 7, "聊天与预览之间保留完整拖动区域");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  const after = await page
    .locator('[data-slot="resizable-panel"]')
    .first()
    .boundingBox();
  assert(after.width > before.width + 30);
  await handle.focus();
  await page.keyboard.press("ArrowLeft");
  // 键盘调整后的尺寸必须真正恢复，而不只断言 localStorage 未丢失。
  const resizedWidth = (
    await page.locator('[data-slot="resizable-panel"]').first().boundingBox()
  ).width;
  assert(resizedWidth < after.width - 1);
  const pref = await page.evaluate(() =>
    localStorage.getItem("imv.remotion.studio-layout"),
  );
  assert(pref);
  await page.reload();
  await page.getByRole("button", { name: "AI 字效", exact: true }).click();
  // 浏览器会话库在 IndexedDB：刷新后记住的会话连同消息从本地恢复到最新版本，不重新创建作品，也不提示删除。
  await page.getByText("已更新暖金色标题和下划线，保留淡入动画。").waitFor();
  await page.getByRole("button", { name: "预览 V2", exact: true }).waitFor();
  assert.equal(await page.getByText(/会话已删除或正在清理/).count(), 0);
  assert.equal(creates, 1);
  assert.equal(imageFetches, 1);
  assert.deepEqual(await storedImage(), [...imageBytes]);
  await page.waitForFunction(() => {
    const image = document.querySelector('img[alt="历史参考图片"]');
    return image?.src.startsWith("blob:") && image.complete && image.naturalWidth === 1;
  });
  assert.deepEqual(await storedContext(), checkpoints[1]);
  // 刷新后通过真实 API helper 取回本地窗口并发送；替身不启动模型任务，不影响布局测试的成功版本。
  await page.evaluate(async () => {
    const api = await import("/src/features/remotion_templates/api.ts");
    await api.message("work-1", { instruction: "缓存验证" });
  });
  assert.equal(imageFetches, 1);
  assert.equal(
    await page.evaluate(() => localStorage.getItem("imv.remotion.studio-layout")),
    pref,
  );
  assert(
    Math.abs(
      (
        await page
          .locator('[data-slot="resizable-panel"]')
          .first()
          .boundingBox()
      ).width - resizedWidth,
    ) < 2,
  );
  await page.getByRole("button", { name: "恢复布局" }).click();
  assert(
    Math.abs(
      (
        await page
          .locator('[data-slot="resizable-panel"]')
          .first()
          .boundingBox()
      ).width - before.width,
    ) < 2,
  );
  // 三栏横排；第二条分隔支持拖动、键盘和刷新恢复，预览保留最小宽度。
  const secondHandle = page.getByRole("separator", { name: "调整预览与参数宽度" });
  const second = await secondHandle.boundingBox();
  assert.equal(second.width, box.width, "两侧分隔带同宽");
  const previewBefore = await page.locator("#preview").boundingBox();
  const parametersBefore = await page.locator("#parameters").boundingBox();
  assert(Math.abs(previewBefore.y - parametersBefore.y) < 2);
  assert(parametersBefore.x >= previewBefore.x + previewBefore.width);
  await page.mouse.move(second.x + second.width / 2, second.y + second.height / 2);
  await page.mouse.down();
  await page.mouse.move(second.x - 60, second.y + second.height / 2, { steps: 8 });
  await page.mouse.up();
  const previewAfter = await page.locator("#preview").boundingBox();
  assert(previewAfter.width < previewBefore.width - 30);
  await secondHandle.focus();
  await page.keyboard.press("ArrowRight");
  const resizedPreview = (await page.locator("#preview").boundingBox()).width;
  assert(resizedPreview > previewAfter.width + 1);
  await page.reload();
  await page.getByRole("button", { name: "AI 字效", exact: true }).click();
  await page.getByRole("button", { name: "预览 V2", exact: true }).waitFor();
  assert(Math.abs((await page.locator("#preview").boundingBox()).width - resizedPreview) < 2);
  const restoredHandle = await secondHandle.boundingBox();
  await page.mouse.move(restoredHandle.x + restoredHandle.width / 2, restoredHandle.y + restoredHandle.height / 2);
  await page.mouse.down();
  await page.mouse.move(0, restoredHandle.y + restoredHandle.height / 2, { steps: 8 });
  await page.mouse.up();
  assert((await page.locator("#preview").boundingBox()).width >= 219);
  await page.getByRole("button", { name: "恢复布局" }).click();
  assert(Math.abs((await page.locator("#preview").boundingBox()).width - previewBefore.width) < 2);
  // 点击成功卡片只替换预览；返回最新后恢复参数编辑。
  await page.getByRole("button", { name: "预览 V1", exact: true }).click();
  await page
    .getByText("正在渲染预览…", { exact: true })
    .waitFor({ state: "hidden" });
  assert(await page.getByLabel("字号", { exact: true }).isDisabled());
  await page.getByRole("button", { name: "返回最新版本" }).click();
  // 「正在渲染预览…」在重新加载开始前可能尚未出现，等它隐藏不代表渲染完成；以 V2 的参数真正下发到新 iframe 为准。
  // 审计复现：iframe 就绪早于状态清空时参数不再下发，这里会一直等不到 V2 文字，而不是靠 20 秒超时解锁蒙混过去。
  await page
    .frameLocator('iframe[title="Remotion 字效播放器"]')
    .locator("#text", { hasText: "让灵感发光" })
    .waitFor({ timeout: 10_000 });
  await page
    .getByLabel("字号", { exact: true })
    .and(page.locator(":enabled"))
    .waitFor({ timeout: 10_000 });
  await page.getByLabel("字号", { exact: true }).fill("104");
  // 收起参数将宽度平分给对话与预览，展开后恢复三栏并保留输入与同一个播放器实例。
  const parameterWidth = (await page.locator("#parameters").boundingBox()).width;
  const chatWidth = (await page.locator("#chat").boundingBox()).width;
  const previewWidth = (await page.locator("#preview").boundingBox()).width;
  const playerNode = await frame.elementHandle();
  await page.getByRole("button", { name: "收起参数", exact: true }).click();
  await page.getByRole("button", { name: "展开参数", exact: true }).waitFor();
  assert((await page.locator("#parameters").boundingBox()).width < 1);
  assert(Math.abs((await page.locator("#chat").boundingBox()).width - chatWidth - parameterWidth / 2) < 2);
  assert(Math.abs((await page.locator("#preview").boundingBox()).width - previewWidth - parameterWidth / 2) < 2);
  await page.getByRole("button", { name: "展开参数", exact: true }).click();
  await page.getByRole("button", { name: "收起参数", exact: true }).waitFor();
  assert.equal(await page.getByLabel("字号", { exact: true }).inputValue(), "104");
  assert(await frame.evaluate((element, original) => element === original, playerNode));
  assert(Math.abs((await page.locator("#parameters").boundingBox()).width - parameterWidth) < 2);
  assert(Math.abs((await page.locator("#chat").boundingBox()).width - chatWidth) < 2);
  assert(Math.abs((await page.locator("#preview").boundingBox()).width - previewWidth) < 2);
  await page.getByRole("button", { name: "预览 V1", exact: true }).click();
  await page.getByRole("dialog").waitFor();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(
    await page.getByLabel("字号", { exact: true }).inputValue(),
    "104",
  );
  await page.getByRole("button", { name: "撤销修改" }).click();
  await page.getByRole("button", { name: "展开 V2 代码" }).click();
  await page.screenshot({
    path: join(screenshots, "imv-remotion-code.png"),
    fullPage: true,
  });
  // 常见桌面尺寸与手机尺寸均不能撑出横向滚动；窄屏切换保留同一播放器。
  await page.setViewportSize({ width: 1280, height: 800 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollHeight <= innerHeight + 4,
    ),
  );
  await page.screenshot({
    path: join(screenshots, "imv-remotion-1280.png"),
    fullPage: true,
  });
  // 场景：聊天栏缩到最窄时，长建议要在卡片内换行，点击发送前可读到完整指令。
  await handle.press("Home");
  const suggestions = page.getByLabel("可选的修改方向");
  const suggestion = suggestions.getByRole("button");
  await suggestion.waitFor();
  assert.ok((await page.locator("#chat").boundingBox()).width <= 281);
  assert.ok(await suggestions.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "建议按钮不能超出回复卡片");
  assert.ok(await suggestion.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1), "建议文字不能截断");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: join(screenshots, "imv-remotion-mobile-chat.png"),
    fullPage: true,
  });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await page.getByRole("tab", { name: "预览与参数", exact: true }).click();
  assert.ok(await page.locator("header").getByRole("button", { name: "历史会话", exact: true }).isVisible());
  await page.screenshot({
    path: join(screenshots, "imv-remotion-mobile-preview.png"),
    fullPage: true,
  });
  assert(await frame.isVisible());
  // 窄屏删除按钮关闭抽屉并打开确认框，删除当前会话后播放器和选择同步释放。
  await page.getByRole("button", { name: "历史会话", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "删除聊天", exact: true })
    .click();
  await page.getByRole("button", { name: "确认删除", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(deleted, true);
  assert.equal(await frame.count(), 0);
  assert.equal(
    await page.evaluate(
      () =>
        Object.keys(localStorage).filter((key) =>
          key.startsWith("imv.remotion.selected:"),
        ).length,
    ),
    0,
  );
  await page.getByRole("button", { name: "历史会话", exact: true }).click();
  await page.getByRole("dialog").getByText("还没有聊天会话").waitFor();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "新建会话" })
    .click();
  // 抽屉带关闭动画，等待卸载完成后再确认没有残留弹窗。
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert.equal(await page.getByRole("dialog").count(), 0);
  await page.getByRole("tab", { name: "聊天", exact: true }).click();
  await page.getByRole("heading", { name: "把想法，变成画面" }).waitFor();
  // 顶栏快捷入口独立于历史列表：先保留未发送文字，再确认顶栏按钮确实重置当前会话。
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("textbox", { name: "字效描述" }).fill("测试顶栏新建");
  await page.locator("header").getByRole("button", { name: "新建会话", exact: true }).click();
  assert.equal(await page.getByRole("textbox", { name: "字效描述" }).inputValue(), "");
  await page.setViewportSize({ width: 390, height: 844 });
  // 新会话的时长选择与自定义输入加宽了工具栏：窄屏与三栏桌面下发送按钮都须留在输入框内，不被裁掉。
  await page.getByRole("combobox", { name: "预览时长" }).click();
  await page.getByRole("option", { name: "自定义", exact: true }).click();
  // Chrome 把「-」这类无法解析的数字输入报告为空值；必须显示错误，而不是只把发送按钮变灰。
  await page.getByLabel("自定义预览时长（秒）").press("-");
  assert.equal(await page.getByLabel("自定义预览时长（秒）").inputValue(), "");
  await page.getByRole("alert").filter({ hasText: "请输入不超过 30 秒、至少 1 帧的时长" }).waitFor();
  await page.getByLabel("自定义预览时长（秒）").fill("99");
  for (const width of [390, 375, 1024]) {
    await page.setViewportSize({ width, height: 844 });
    const box = await page.evaluate(() => {
      const send = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("发送"));
      const form = send.closest("form").getBoundingClientRect();
      const button = send.getBoundingClientRect();
      return { inside: button.left >= form.left && button.right <= form.right };
    });
    assert(box.inside, `发送按钮在 ${width}px 下溢出输入框`);
  }
  await page.screenshot({
    path: join(screenshots, "imv-remotion-duration-1024.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  // 损坏的本地偏好不能阻止打开工作区，也不能生成 NaN 或挤掉面板。
  await page.evaluate(() =>
    localStorage.setItem("imv.remotion.studio-layout", '{"history":"bad"}'),
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.reload();
  await page.getByRole("button", { name: "AI 字效", exact: true }).click();
  await page.getByRole("button", { name: "保存资产", exact: true }).waitFor();
  assert(
    Math.abs(
      (
        await page
          .locator('[data-slot="resizable-panel"]')
          .first()
          .boundingBox()
      ).width - before.width,
    ) < 2,
  );
  assert.equal(errors.length, 0, errors.join("\n"));
  console.log(
    "PASS: 模型窗口和 PNG 字节落盘后确认、刷新后从本地原样重放且不重读云端图片，预览尺寸、三栏拖拽与键盘调整、参数收起与展开、栏宽恢复、刷新后从本地库恢复会话、历史预览、未保存保护、新增聊天、桌面删除确认与窄屏删除清理、新会话时长工具栏不溢出及 390px 窄屏布局。截图：" +
      screenshots,
  );
} finally {
  await browser.close();
}
