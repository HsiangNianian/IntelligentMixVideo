/** bun tests/backfill-template.browser.mjs：模拟桌面快照和慢绘制 SDK，验证补图、编辑器保存、全屏取帧和 iframe 交互，不连接业务服务。 */
import assert from "node:assert/strict";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { ListSpritesResponseSchema, SpriteKind } from "../src/generated/imv/sprite/v1/sprite_pb.ts";
import { SaveTemplateRequestSchema } from "../src/generated/imv/template/v1/template_pb.ts";
import { jsonListResponse, jsonTemplateResponse, savedTemplate } from "./fixtures.ts";

/** 读取实际上传的封面，检查上、中、下三处的图层颜色，避免只验证播放器回执。 */
async function coverColors(page, png) {
  return page.evaluate(async bytes => {
    const frame = await createImageBitmap(new Blob([new Uint8Array(bytes)], {type:"image/png"}));
    const ctx = new OffscreenCanvas(frame.width, frame.height).getContext("2d");
    ctx.drawImage(frame, 0, 0);
    return [1 / 6, 1 / 2, 5 / 6].map(y => [...ctx.getImageData(frame.width / 2, frame.height * y, 1, 1).data]);
  }, [...png]);
}

/** 解析真实表单上传，返回封面和刷新标志。 */
async function coverForm(request) {
  return new Response(request.postDataBuffer(), { headers: { "Content-Type": request.headers()["content-type"] } }).formData();
}

// 颜色标记视频帧号、标题和字幕，只有发出定位回执后一段时间才能截到三者。
const sdk = `window.AliyunTimelinePlayer = class {
  static getSubtitleEffectColorStyles() {} static getSubtitleBubbles() {} static getVideoFilters() {}
  static getVideoEffects() {} static getVideoTransitions() {}
  listeners = new Set();
  event$ = { subscribe: fn => (this.listeners.add(fn), { unsubscribe: () => this.listeners.delete(fn) }) };
  emit(type) { for (const fn of this.listeners) fn({type, data:{currentTime:this.time}}); }
  constructor({container}) {
    this.canvas = document.createElement("canvas"); this.canvas.id = "subtitle-canvas";
    this.canvas.width = 60; this.canvas.height = 90; this.canvas.style = "width:100%;height:100%";
    container.append(this.canvas);
    // 模拟快照尚未返回时 SDK 的真实逐帧 render 回报。
    parent.renderFrame = frame => {
      this.time = frame / 30;
      this.canvas.style.background = "rgb(" + frame + ",0,0)";
      this.emit("render");
    };
  }
  async setTimeline(timeline) {
    // 测试模板的 IMS 标题在最上层，AI 接管字幕时，SDK 只收到一条文字轨。
    const texts = timeline.VideoTracks.filter(row => row.Type === "Subtitle");
    this.title = texts.at(-1).VideoTrackClips[0].Content;
    this.hasSubtitle = texts.length > 1;
    setTimeout(() => this.emit("canplay"), 30);
  }
  pause() {} destroy() {}
  get currentTime() { return this.time || 0; }
  set currentTime(t) {
    this.time = t === 1 && parent.wrongSeek ? 31 / 30 : t; this.emit("playerSeeked");
    this.canvas.style.background = "rgb(" + Math.round(this.time * 30) + ",0,0)";
    if (t !== 1) return;
    const {width, height} = frameElement.closest(".template-preview-frame").getBoundingClientRect();
    parent.seekSize = [width, height];
    const paint = () => {
      const ctx = this.canvas.getContext("2d"), mark = document.createElement("canvas");
      mark.width = 60; mark.height = 30;
      const brush = mark.getContext("2d");
      ctx.clearRect(0,0,60,90);
      brush.fillStyle = this.title === "保存的标题" ? "cyan" : "lime";
      brush.fillRect(0,0,60,30); ctx.drawImage(mark,0,0);
      if (this.hasSubtitle) {
        brush.fillStyle = "blue"; brush.fillRect(0,0,60,30); ctx.drawImage(mark,0,60);
      }
    };
    if (parent.holdText) parent.paintTitle = paint;
    else setTimeout(paint,350);
  }
}`;
const server = await createServer({ define: { "import.meta.env.VITE_API_URL": "window.location.origin" }, server: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  await server.listen();
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch(process.env.IMV_CHROME_PATH ? { executablePath: process.env.IMV_CHROME_PATH } : { channel: "chrome" });
  const page = await browser.newPage();
  page.on("pageerror", error => console.error(error.message));
  const client = await page.context().newCDPSession(page);
  const template = savedTemplate();
  let cover, captures = 0, reads = 0, platform, moveDuringSnapshot = false;
  // 桌面 IPC 边界返回实际整页 PNG；取帧、画布裁剪及上传使用产品代码。
  await page.exposeFunction("snapshot", async documentSize => {
    captures++;
    assert.equal(Boolean(documentSize), platform !== "Macintosh");
    assert.deepEqual(await page.evaluate(() => {
      const {width, height} = document.querySelector("[data-snapshot] .template-preview-frame").getBoundingClientRect();
      return [width, height];
    }), await page.evaluate(() => window.seekSize));
    if (moveDuringSnapshot) await page.evaluate(async () => {
      window.renderFrame(31);
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    });
    const options = documentSize
      ? { clip: { x: 0, y: 0, width: documentSize[0], height: documentSize[1], scale: 1 }, captureBeyondViewport: true }
      : {};
    const {data} = await client.send("Page.captureScreenshot", options);
    if (moveDuringSnapshot) await page.evaluate(() => window.renderFrame(30));
    return data;
  });
  await page.addInitScript(() => {
    const query = new URLSearchParams(location.search);
    if (query.has("browser")) {
      window.shareRequests = 0;
      navigator.mediaDevices.getDisplayMedia = async () => { window.shareRequests++; throw new Error("无需申请共享"); };
      return;
    }
    window.isTauri = true;
    const os = query.get("os");
    window.wrongSeek = query.has("wrongSeek");
    Object.defineProperty(navigator, "userAgent", { value: os || navigator.userAgent });
    window.testFocus = value => {
      Object.defineProperty(document, "hasFocus", { configurable: true, value: () => value });
      window.dispatchEvent(new Event(value ? "focus" : "blur"));
    };
    if (os === "Linux") window.testFocus(false);
    if (query.has("editor")) window.holdText = true;
    window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
      if (cmd === "preview_video_list") return [null, null, null];
      if (cmd === "preview_media_base") return location.origin;
      if (cmd === "preview_snapshot") return Uint8Array.from(atob(await window.snapshot(args.documentSize ?? null)), ch => ch.charCodeAt(0)).buffer;
    } };
  });
  await page.route("**/player.js", route => route.fulfill({ contentType: "application/javascript", body: sdk }));
  await page.route("**/player.css", route => route.fulfill({ contentType: "text/css", body: "" }));
  await page.route(base + "/sample/*", route => route.fulfill({ path: "public/preview/sample-" + route.request().url().at(-1) + ".mp4", contentType: "video/mp4" }));
  await page.route(base + "/template", async route => route.fulfill({ json: await jsonListResponse([template]).json() }));
  const item = base + "/template/" + template.template_id;
  await page.route(item, async route => { reads++; await route.fulfill({ json: await jsonTemplateResponse(template, "get").json() }); });
  await page.route(item + "/cover", route => route.fulfill({ body: cover, contentType: "image/png" }));
  await page.route(item + "/cover/" + template.template_id, async route => {
    const data = await coverForm(route.request());
    assert.equal(data.get("refresh"), "true");
    cover = Buffer.from(await data.get("file").arrayBuffer());
    template.cover = { source: "builtin", revision: "published", publishedRevision: "published", url: item + "/cover" };
    await route.fulfill({ json: { url: template.cover.url, source: "builtin", revision: "published", published_revision: "published" } });
  });
  // 直接挂载主页或编辑器，避免外壳的更新检查等无关桌面命令。
  const html = `<!doctype html><div id="root"></div><script type="module">
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { Tooltip } from "radix-ui";
    import { Toaster } from "sonner";
    import { TemplateHome } from "/src/features/templates/TemplateHome.tsx";
    import { TemplateWorkspace } from "/src/features/templates/TemplateWorkspace.tsx";
    import "/src/styles/globals.css";
    import "/src/features/templates/template-workspace.css";
    createRoot(document.getElementById("root")).render(React.createElement(
      Tooltip.Provider, null, React.createElement(Toaster), location.search.includes("editor")
        ? React.createElement(TemplateWorkspace, {selection:{templateId:"${template.template_id}"}})
        : React.createElement(TemplateHome)
    ));
  </script>`;
  await page.route(base + "/backfill.html*", async route => route.fulfill({contentType: "text/html", body: await server.transformIndexHtml("/backfill.html", html)}));
  for (platform of ["Linux", "Windows", "Macintosh"]) {
    delete template.cover;
    captures = reads = 0;
    const address = base + "/backfill.html?os=" + platform;
    await page.goto(address);
    if (platform === "Linux") {
      // Wayland 最小化可仍报告 visible。测试先恢复窗口，再在 IMS 位图返回前失焦。
      const host = page.locator(".home-cover-capture");
      await host.waitFor({ state:"attached" });
      assert.equal(await host.locator(".template-preview-frame").count(), 0);
      await page.evaluate(() => { window.holdText = true; window.testFocus(true); });
      await page.waitForFunction(() => document.querySelector("[data-cover-time='1']"));
      await page.evaluate(() => window.testFocus(false));
      await host.locator(".template-preview-frame").waitFor({state:"detached"});
      assert.equal(captures, 0);
      await page.evaluate(() => { window.holdText = false; window.testFocus(true); });
    }
    for (let visit = 0; visit < 2; visit++) {
      if (visit) await page.goto(address);
      await page.locator("article img[src^='blob:']").first().waitFor({timeout:20000});
      assert.equal(captures, 1);
      assert.equal(reads, 1);
    }
    assert.deepEqual(await coverColors(page, cover), [[0, 255, 0, 255], [30, 0, 0, 255], [0, 0, 255, 255]]);
    console.log("PASS:", platform, "快照参数与裁剪，PNG 含第 30 帧、标题及字幕；再次打开复用");
  }
  // 31 帧与 30 帧在界面都显示为 1.0 秒。即使回执前恢复到 30 帧，刚截到的 PNG 也不能发布。
  const previous = cover;
  template.cover = { ...template.cover, revision: template.template_id, publishedRevision: template.template_id };
  moveDuringSnapshot = true;
  await page.goto(base + "/backfill.html?os=" + platform);
  await page.getByText(/截图期间预览已变化/).waitFor({timeout:20000});
  assert.equal(cover, previous);
  assert.equal(template.cover.publishedRevision, template.template_id);
  console.log("PASS: 截图期间偏移一帧又回到目标时保留原封面");
  // 定位回执报告相邻帧，暂停状态没有后续 render。即使输入游标处于 1 秒也不能截取。
  moveDuringSnapshot = false;
  const count = captures;
  await page.goto(base + "/backfill.html?os=" + platform + "&wrongSeek");
  await page.getByText(/播放器未确认第 30 帧/).waitFor({timeout:20000});
  assert.equal(captures, count);
  assert.equal(cover, previous);
  console.log("PASS: SDK 确认第 31 帧时没有截图或覆盖已发布图");

  // 浏览器拿到旧列表，另一客户端已在详情中发布；网格封面应直接显示，无须交互或共享。
  reads = 0;
  template.cover = { ...template.cover, revision: "peer", publishedRevision: "peer" };
  await page.route(base + "/template", async route => route.fulfill({ json: await jsonListResponse([{ ...template, cover: undefined }]).json() }));
  await page.goto(base + "/backfill.html?browser");
  await page.locator("article img[src^='blob:']").waitFor();
  assert.equal(reads, 1);
  assert.equal(await page.getByRole("button", { name: "共享当前标签页以补截封面" }).count(), 0);
  assert.equal(await page.evaluate(() => window.shareRequests), 0);
  console.log("PASS: 浏览器从详情采用其他客户端已发布的封面，无须共享标签页");

  // 保存含 IMS 标题和 AI 字幕的模板，定位后重新聚焦会刷新目录。即使标题位图迟到，编辑器也应立即可用。
  let writes = 0, uploaded;
  const sprite = { spriteId: "caption", name: "字幕", kind: SpriteKind.TEXT, canvas: { width: 1080, height: 1920, fps: 30, previewFrames: 90 } };
  const transition = { ...sprite, spriteId: "wipe", name: "转场", kind: SpriteKind.TRANSITION_OVERLAY };
  template.clips = [
    { id: "clip", sprite_id: sprite.spriteId, text_target: "subtitle", start: 0, duration: 30, parameters: {}, transform: {} },
    // 老模板的转场时长由目录补齐，聚焦后时长不变时不应重建时间线。
    { id: "legacy", sprite_id: transition.spriteId, transition_boundary: 1, start: 0, duration: null, parameters: {}, transform: {} },
  ];
  await page.route(base + "/api/sprites", route => {
    return route.fulfill({ contentType: "application/x-protobuf", body: Buffer.from(toBinary(ListSpritesResponseSchema, create(ListSpritesResponseSchema, { sprites: [sprite, transition] }))) });
  });
  await page.route(base + "/api/sprites/stream", route => route.fulfill({ status: 204 }));
  await page.route(base + "/api/sprites/caption/preview**", route => route.fulfill({ contentType: "text/html", body: `
    <div style="position:absolute;inset:45% 25%;background:magenta"></div><script>
    const channel = location.hash.slice(1);
    addEventListener("message", ({data}) => {
      if (data.type === "imv-preview-update") parent.postMessage({type:"imv-preview-rendered", channel, requestId:data.requestId}, "*");
      if (data.captureId && data.time === 1) parent.postMessage({type:"imv-preview-frame-rendered", channel, captureId:data.captureId}, "*");
    });
    parent.postMessage({type:"imv-preview-ready", channel, host:true, sync:true, captureSeek:true}, "*");
  </script>` }));
  await page.route(base + "/template", async route => {
    assert.equal(route.request().method(), "POST");
    writes++;
    const saved = fromBinary(SaveTemplateRequestSchema, route.request().postDataBuffer());
    template.tracks[0].editor.title = saved.tracks.tracks.find(track => track.target === "title").editor.title;
    assert.equal(template.tracks[0].editor.title, "保存的标题");
    template.cover = { ...template.cover, revision: "editor" };
    await route.fulfill({ json: await jsonTemplateResponse(template, "save").json() });
  });
  await page.route(item + "/cover/editor", async route => {
    assert.equal(route.request().method(), "PUT");
    const data = await coverForm(route.request());
    uploaded = Buffer.from(await data.get("file").arrayBuffer());
    await route.fulfill({ json: { revision: "editor", url: item + "/cover" } });
  });
  const title = page.getByLabel("示例文字", { exact: true });
  /** 每种快照模式从同一修订开始，暂停在独立预览等待标题绘制的阶段。 */
  async function saveForCover(system) {
    platform = system;
    writes = 0;
    uploaded = undefined;
    template.cover = { ...template.cover, revision: "peer" };
    template.tracks[0].editor.title = "旧标题";
    await page.goto(base + "/backfill.html?os=" + platform + "&editor");
    await page.waitForSelector("form [data-cover-ready=true]");
    await page.getByRole("tab", { name: "外观与效果" }).click();
    await title.fill("保存的标题");
    await page.getByRole("button", { name: "保存模板" }).click();
    await page.waitForFunction(() => !!window.paintTitle);
  }
  await saveForCover("Windows");
  const progress = page.getByLabel("预览进度", {exact: true});
  assert.equal(await title.isEnabled(), true, "封面绘制不能锁住编辑器");
  await page.getByText("封面更新中…").waitFor();
  await progress.press("ArrowRight");
  await page.waitForSelector("form [data-cover-time='0.1']");
  const refreshed = page.waitForResponse(base + "/api/sprites");
  await page.evaluate(() => window.testFocus(true));
  await (await refreshed).finished();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.waitForSelector("[data-capturing] [data-cover-seek-painted]");
  assert.equal(await progress.inputValue(), "0.1", "刷新字幕目录不应重置播放位置");
  assert.equal(await page.locator("form [data-capturing]").count(), 0);
  assert.equal(uploaded, undefined);
  await title.fill("后续草稿");
  // 整页快照仍能在全屏期间截取视口外的画布。
  await page.locator("form .template-preview-fullscreen").click();
  await page.waitForFunction(() => !!document.fullscreenElement);
  const published = page.waitForResponse(item + "/cover/editor", { timeout: 5000 });
  await page.evaluate(() => window.paintTitle());
  await published;
  await page.evaluate(() => document.exitFullscreen());
  await page.getByText("封面更新中…").waitFor({state: "detached"});
  assert.equal(await title.inputValue(), "后续草稿");
  assert.equal(writes, 1);
  assert.deepEqual(await coverColors(page, uploaded), [[0, 255, 255, 255], [255, 0, 255, 255], [30, 0, 0, 255]], "PNG 应包含已保存的标题、AI 字幕和第 30 帧");
  assert.equal(await page.locator(".home-cover-capture").count(), 0);
  console.log("PASS: 重新聚焦和继续编辑不打断第 30 帧取图，封面回执不覆盖新草稿");

  // 视口快照会被全屏播放器遮挡。退出后应自动用保存时的画面恢复，不能发布遮挡图或要求手动重试。
  await saveForCover("Macintosh");
  await title.fill("后续草稿");
  const before = captures;
  await page.locator("form .template-preview-fullscreen").click();
  await page.waitForFunction(() => !!document.fullscreenElement);
  await page.evaluate(() => { window.holdText = false; window.paintTitle(); });
  await page.locator(".home-cover-capture .template-preview-frame").waitFor({ state: "detached", timeout: 5000 });
  assert.equal(captures, before);
  assert.equal(await page.getByText("封面更新中…").count(), 1);
  await page.evaluate(() => document.exitFullscreen());
  await page.getByText("封面更新中…").waitFor({ state: "detached", timeout: 10000 });
  assert.equal(writes, 1);
  assert.equal(await title.inputValue(), "后续草稿");
  assert.ok(uploaded);
  assert.deepEqual(await coverColors(page, uploaded), [[0, 255, 255, 255], [255, 0, 255, 255], [30, 0, 0, 255]]);
  console.log("PASS: 退出全屏后自动恢复视口取帧，保留保存版本与后续草稿");

  // 双击字幕的拖动框仍编辑资产，不能触发画面双击。
  const picture = page.locator("form .template-preview-frame");
  await picture.getByRole("button", { name: "选择文字：字幕" }).click();
  await picture.getByRole("slider", { name: "拖动调整位置：字幕" }).dblclick();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);

  // 无叠加层时，SDK 的控件能接收真实指针事件；双击其画布可全屏，焦点留在 iframe 时也能退出。
  template.clips = [];
  await page.goto(base + "/backfill.html?os=Macintosh&editor");
  await page.waitForSelector("form [data-cover-ready=true]");
  const sdkFrame = picture.frameLocator('iframe[title="模板预览播放器"]');
  await sdkFrame.locator("body").evaluate(body => {
    const button = document.createElement("button");
    button.textContent = "SDK";
    button.style = "position:absolute;top:40%;left:10%";
    button.onclick = () => button.textContent += "!";
    body.append(button);
  });
  const control = sdkFrame.getByRole("button");
  await control.dblclick();
  assert.equal(await control.textContent(), "SDK!!");
  await sdkFrame.locator("canvas").dblclick();
  await page.getByRole("button", { name: "退出全屏" }).waitFor();
  await control.press("Escape");
  await page.getByRole("button", { name: "全屏预览" }).waitFor();
  assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
  console.log("PASS: 字幕拖动框与 SDK 控件保留交互，SDK 画布支持双击和 Esc");
} finally {
  await browser?.close();
  await server.close();
}
