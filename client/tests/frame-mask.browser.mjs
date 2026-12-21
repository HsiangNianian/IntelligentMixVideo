/** 真实跨域图片缓存、Canvas 与 IMS SDK 回归。执行 bun tests/frame-mask.browser.mjs，需要 Chrome、FFmpeg 和 SDK 网络。 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const cache = resolve("node_modules/.cache/frame-mask-tests");
mkdirSync(cache, { recursive: true });
// 给测试视频加入静音轨，避免 Chrome 在 IMS 连续定位无声视频首帧时卡在 seeking。
const video = spawnSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=green:size=180x320:rate=30",
  "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100", "-c:a", "aac",
  "-t", "10", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", resolve(cache, "video.mp4")], { encoding: "utf8" });
assert.equal(video.status, 0, video.error?.message || video.stderr);
const { geometry: cases, gradient: gradientCases } = JSON.parse(readFileSync("../server/tests/frame_mask_cases.json", "utf8"));
// 用独立端口复现旧服务端响应。Playwright 路由拦截会关闭 HTTP 缓存，跨域回归完成前不用它。
const images = new Map();
let selection;
const imageApi = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const origin = request.headers.get("Origin");
    const headers = origin ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {};
    if (request.method === "POST") {
      assert.equal(new URL(request.url).pathname, "/template/frame-mask-images/crop");
      // 只模拟存储端的选区裁剪，保留浏览器的实际上传、跨域和 HTTP 缓存行为。
      const body = await request.formData();
      const file = body.get("file");
      selection = JSON.parse(body.get("crop"));
      const cropped = await page.evaluate(async ([src, { x, y, width, height }]) => {
        const image = new Image(); image.src = src; await image.decode();
        const canvas = document.createElement("canvas"); canvas.width = width; canvas.height = height;
        canvas.getContext("2d").drawImage(image, x, y, width, height, 0, 0, width, height);
        return canvas.toDataURL();
      }, [`data:image/png;base64,${Buffer.from(await file.arrayBuffer()).toString("base64")}`, selection]);
      const imageId = file.name === "top.png" ? "a".repeat(64) : "b".repeat(64);
      images.set(imageId, Buffer.from(cropped.split(",")[1], "base64"));
      return Response.json({ imageId, cropped: true }, { status: 201, headers });
    }
    const image = images.get(new URL(request.url).pathname.split("/").at(-1));
    if (!image) return Response.json({ detail: "蒙版图片不存在" }, { status: 404, headers });
    return new Response(image, { headers: { ...headers, "Content-Type": "image/png", "Cache-Control": "public, max-age=31536000, immutable" } });
  },
});
const html = `<!doctype html><html><body><div id="root"></div><script type="module">
import React from 'react';
import {createRoot} from 'react-dom/client';
import {setApiBase} from '/src/lib/api-base.ts';
import {TemplatePreview} from '/src/features/templates/TemplatePreview.tsx';
import {FrameMaskPanel} from '/src/features/templates/FrameMaskPanel.tsx';
import {newDraft} from '/src/features/templates/model.ts';
import {newFrameMask,frameMaskImage} from '/src/features/templates/frameMask.ts';
import {previewContext,resolveTemplate} from '/src/features/templates/tracks.ts';
import '/src/styles/globals.css';
import '/src/features/templates/template-workspace.css';
setApiBase('http://localhost:${imageApi.port}');
const root=createRoot(document.getElementById('root')), draft=newDraft();
draft.tracks[0].editor.title='蒙版上的标题';
draft.tracks[0].editor.titleY=10;
const media=Array.from({length:3},()=>({url:location.origin+'/node_modules/.cache/frame-mask-tests/video.mp4',duration:10,width:180,height:320}));
const resolved=resolveTemplate(draft,previewContext(media));
window.mount=(mask)=>root.render(React.createElement('div',{className:'template-workspace flex'},React.createElement('div',{className:'flex-1'},React.createElement(TemplatePreview,{
 draft:{...draft,frame_mask:mask},media,resolved,videoInputKey:'mask',onMediaChange:()=>{},onCatalog:()=>{}
})),mask&&React.createElement('aside',{className:'w-80'},React.createElement(FrameMaskPanel,{mask,onChange:window.mount,onRemove:()=>window.mount(undefined),onClose:()=>{}}))));
window.mask=newFrameMask();
// 验证旧模板的半透明像素和布局，再用同一张图手动选取底部蓝色区域。
window.checkImagePixels=async()=>{
 const source=document.createElement('canvas');source.width=90;source.height=160;
 const paint=source.getContext('2d');paint.fillStyle='rgba(255,0,0,0.5)';paint.fillRect(0,0,90,80);
 paint.fillStyle='#0000ff';paint.fillRect(0,80,90,80);
 const data=source.toDataURL('image/png'),image=new Image();image.src=data;await image.decode();
 const bar={enabled:true,height:20,color:'#00ff00',imageId:'a'.repeat(64)};
 const result=new Image();result.src=frameMaskImage({top:bar,bottom:{...bar,height:30}},90,160,new Map([[bar.imageId,image]]));await result.decode();
 const output=document.createElement('canvas');output.width=90;output.height=160;const ctx=output.getContext('2d');ctx.drawImage(result,0,0);
 for(const [x,y,expected] of [[0,2,[255,0,0,128]],[89,10,[255,0,0,128]],[45,31,[0,0,255,255]],[45,32,[0,0,0,0]],[45,111,[0,0,0,0]],[45,120,[255,0,0,128]],[45,159,[0,0,255,255]]]){
  if(String(ctx.getImageData(x,y,1,1).data)!==String(expected))throw Error('图片像素不一致：'+x+','+y);
 }
 // 最大缩放时恰好选中 18 × 6 蓝色块，红色外框能暴露预览缩放时的越界采样。
 paint.fillStyle='red';paint.fillRect(35,76,20,8);
 paint.fillStyle='blue';paint.fillRect(36,77,18,6);
 const top=source.toDataURL('image/png');
 paint.fillStyle='#ffcc00';paint.fillRect(0,0,90,160);
 return [top,source.toDataURL('image/png')];
};
window.checkPixels=async(cases)=>{
 for(const item of cases){
  const mask={top:{enabled:true,height:item.top,color:'#112233'},bottom:{enabled:true,height:item.bottom,color:'#445566'}};
  const url=frameMaskImage(mask,80,item.height);
  if(!item.expected.length){if(url!==undefined)throw Error('零高度应省略');continue;}
  const image=new Image();image.src=url;await image.decode();
  const canvas=document.createElement('canvas');canvas.width=80;canvas.height=item.height;
  const ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);
  for(let y=0;y<item.height;y++){
   let expected=[0,0,0,0];
   for(const [start,size] of item.expected)if(y>=start&&y<start+size)expected=start===0?[17,34,51,255]:[68,85,102,255];
   for(const x of [0,79])if(String(ctx.getImageData(x,y,1,1).data)!==String(expected))throw Error('像素不一致：'+item.height+':'+x+','+y);
  }
 }
};
window.checkGradientPixels=async(cases)=>{
 for(const item of cases){
  const bar={enabled:true,height:item.barHeight,color:item.color,gradient:item.gradient};
  const url=frameMaskImage({top:bar,bottom:bar},80,item.height);
  if(!item.expected.length){if(url!==undefined)throw Error('零高度应省略');continue;}
  const image=new Image();image.src=url;await image.decode();
  const canvas=document.createElement('canvas');canvas.width=80;canvas.height=item.height;
  const ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);
  for(let y=0;y<item.height;y++){
   const size=item.expected.length,row=y<size?y:y-(item.height-size);
   const expected=item.expected[row]??[0,0,0,0];
   for(const x of [0,79])if(String(ctx.getImageData(x,y,1,1).data)!==String(expected))throw Error('渐变像素不一致：'+item.name+':'+x+','+y);
  }
 }
};
window.pixels=(rows=[10,352,353,1000,1600,1601,1910])=>{
 const frame=document.querySelector('iframe[title="模板预览播放器"]');
 const canvases=[...frame.contentDocument.querySelectorAll('canvas')];
 const canvas=document.createElement('canvas');canvas.width=1080;canvas.height=1920;
 const ctx=canvas.getContext('2d');
 for(const layer of canvases)ctx.drawImage(layer,0,0,1080,1920);
 // 检查精确栏高边界及原视频内部；原视频已有的边缘缩放不属于蒙版，四角满铺另由 edgePixels 检查。
 return rows.map(y=>[...ctx.getImageData(10,y,1,1).data]);
};
window.edgePixels=()=>{
 const doc=document.querySelector('iframe[title="模板预览播放器"]').contentDocument;
 const canvas=document.createElement('canvas');canvas.width=1080;canvas.height=1920;
 const ctx=canvas.getContext('2d');
 for(const layer of doc.querySelectorAll('canvas'))ctx.drawImage(layer,0,0,1080,1920);
 return [[0,0],[1079,0],[0,1919],[1079,1919]].map(([x,y])=>[...ctx.getImageData(x,y,1,1).data]);
};
</script></body></html>`;
const server = await createServer({ server: { host: "localhost", port: 0, open: false }, plugins: [{
  name: "frame-mask-test",
  configureServer(vite) {
    vite.middlewares.use("/__frame_mask", async (_req, res, next) => {
      try { res.setHeader("Content-Type", "text/html"); res.end(await vite.transformIndexHtml("/__frame_mask", html)); }
      catch (error) { next(error); }
    });
  },
}] });
let browser;
let page;
try {
  await server.listen();
  browser = await chromium.launch({
    ...(process.env.IMV_TEST_CHROME ? { executablePath: process.env.IMV_TEST_CHROME } : { channel: "chrome" }),
    headless: true, args: ["--enable-unsafe-swiftshader"],
  });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on("pageerror", (error) => console.error(error.message));
  page.on("console", (message) => { if (message.type() === "error") console.error(message.text().slice(0, 400)); });
  page.setDefaultTimeout(60000);
  // SDK 用未插入 DOM 的 video，只记录真正开始播放的元素。
  await page.addInitScript(() => {
    if (location.pathname !== "/template-preview.html") return;
    const create = document.createElement.bind(document);
    document.createElement = (...args) => {
      const element = create(...args);
      if (element instanceof HTMLVideoElement) element.addEventListener("playing", () => { window.maskVideo = element; });
      return element;
    };
  });
  // preload=metadata 时 Chrome 可能等到点击播放才继续缓冲，点击后再核对实际视频。
  const playSdk = async () => {
    await page.getByRole("button", { name: "播放", exact: true }).click();
    await page.waitForFunction(() => document.querySelector("iframe").contentWindow.maskVideo?.paused === false);
  };
  await page.goto(`http://localhost:${server.httpServer.address().port}/__frame_mask`);
  await page.waitForFunction(() => window.mount);
  await page.evaluate((cases) => window.checkPixels(cases), cases);
  await page.evaluate((cases) => window.checkGradientPixels(cases), gradientCases);
  const [top, bottom] = (await page.evaluate(() => window.checkImagePixels())).map(data => Buffer.from(data.split(",")[1], "base64"));
  // 先写入旧客户端不带 Origin 的强缓存，再验证下方真实上传、缩略图解码和 SDK 画面。
  images.set("a".repeat(64), top);
  await page.evaluate(async url => {
    const old = new Image();
    old.src = url;
    await old.decode();
  }, `http://localhost:${imageApi.port}/template/frame-mask-images/${"a".repeat(64)}`);
  await page.evaluate(() => window.mount(window.mask));
  await page.getByText("预览已就绪，点击播放查看效果", { exact: true }).waitFor();
  await page.waitForFunction(() => String(window.pixels()[0]) === "14,44,66,255" && window.pixels()[3][1] > 50, undefined, { polling: 250 });
  await playSdk();
  await page.waitForFunction(() => Number(document.querySelector('input[aria-label="预览进度"]').value) >= 0.5);
  await page.getByRole("button", { name: "暂停", exact: true }).click();
  const pixels = await page.evaluate(() => window.pixels());
  for (const index of [0,1,5,6]) assert.deepEqual(pixels[index], [14,44,66,255]);
  const edges = await page.evaluate(() => window.edgePixels());
  console.log("四角像素", edges);
  for (const pixel of edges) assert.deepEqual(pixel, [14,44,66,255], "蒙版应覆盖四角，不能留下透明或黑边");
  for (const index of [2,3,4]) assert(pixels[index][1] > pixels[index][0] + 50, "中部应透出绿色视频");
  await page.screenshot({ path: resolve(cache, "enabled.png") });
  // 保持素材和时间对象不变，只改蒙版；无需刷新整个播放器。
  await page.evaluate(() => window.mount({ ...window.mask, top: { ...window.mask.top, color: "#aa2244" } }));
  await page.waitForFunction(() => String(window.pixels()[0]) === "170,34,68,255");
  // 从真实参数面板开启反向渐变，颜色、方向与范围改动均暂停回零后自动刷新。
  await page.getByRole("radio", { name: "上栏渐变", exact: true }).click();
  await page.getByRole("radio", { name: "下栏渐变", exact: true }).click();
  await page.waitForFunction(() => String(window.pixels([0,352,1601,1919])) === "7,16,31,255,170,34,68,255,14,44,66,255,7,16,31,255");
  await playSdk();
  await page.waitForFunction(() => Number(document.querySelector('input[aria-label="预览进度"]').value) >= 1);
  await page.getByLabel("上栏渐变范围", { exact: true }).fill("50");
  await page.waitForFunction(() => Number(document.querySelector('input[aria-label="预览进度"]').value) === 0);
  assert.equal(await page.getByRole("button", { name: "暂停", exact: true }).count(), 0);
  await page.waitForFunction(() => String(window.pixels([0,176,264,352])) === "7,16,31,255,7,16,31,255,89,25,50,255,170,34,68,255");
  await page.getByRole("radio", { name: "上栏上到下", exact: true }).click();
  await page.waitForFunction(() => String(window.pixels([0,88,176,352])) === "170,34,68,255,89,25,50,255,7,16,31,255,7,16,31,255");
  await page.screenshot({ path: resolve(cache, "gradient.png") });
  await page.getByRole("radio", { name: "上栏纯色", exact: true }).click();
  assert.equal(await page.getByLabel("上栏结束色", { exact: true }).count(), 0);
  await page.waitForFunction(() => window.pixels([0,176,352]).every(pixel => String(pixel) === "170,34,68,255"));
  // 按 #353 的 18.4% 和 16.6% 分别设置两张图片，缩略图和播放中的画布都应显示。
  await page.getByLabel("上传上栏图片", { exact: true }).setInputFiles({ name: "top.png", mimeType: "image/png", buffer: top });
  const crop = page.getByRole("button", { name: "移动裁剪框" });
  await crop.focus();
  await page.getByRole("radio", { name: "保留整图" }).click();
  const bar = page.getByLabel("上栏裁剪预览");
  await page.waitForFunction(() => {
    const ctx = document.querySelector('canvas[aria-label="上栏裁剪预览"]').getContext("2d");
    return ctx.getImageData(0, 0, 1, 1).data[3] === 0 && String(ctx.getImageData(540, 265, 1, 1).data) === "0,0,255,255";
  });
  await page.getByRole("radio", { name: "裁剪铺满" }).click();
  await page.getByRole("slider", { name: "裁剪缩放" }).press("End");
  await page.getByText("选区 18 × 6", { exact: false }).waitFor();
  await page.waitForFunction(() => {
    const ctx = document.querySelector('canvas[aria-label="上栏裁剪预览"]').getContext("2d");
    return [[0, 0], [540, 0], [1079, 352], [0, 176]].every(([x, y]) => String(ctx.getImageData(x, y, 1, 1).data) === "0,0,255,255");
  });
  await page.getByRole("button", { name: "重置选区" }).click();
  const box = await crop.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height + 10, { steps: 8 });
  await page.mouse.up();
  assert.equal(selection, undefined);
  assert.deepEqual(await bar.evaluate(canvas => [...canvas.getContext("2d").getImageData(0, 0, 1, 1).data]), [0, 0, 255, 255]);
  await page.screenshot({ path: resolve(cache, "crop.png") });
  await page.getByRole("button", { name: "确认上传" }).click();
  await page.getByRole("img", { name: "上栏图片缩略图" }).evaluate(image => image.decode());
  assert.deepEqual(selection, { x: 0, y: 131, width: 90, height: 29 });
  await page.waitForFunction(() => String(window.pixels([300])[0]) === "0,0,255,255");
  await page.getByLabel("上传下栏图片", { exact: true }).setInputFiles({ name: "bottom.png", mimeType: "image/png", buffer: bottom });
  await page.getByRole("button", { name: "确认上传" }).click();
  await page.getByRole("img", { name: "下栏图片缩略图" }).evaluate(image => image.decode());
  await page.waitForFunction(() => String(window.pixels([352,1601])) === "0,0,255,255,255,204,0,255");
  await playSdk();
  await page.waitForFunction(() => Number(document.querySelector('input[aria-label="预览进度"]').value) >= 0.5);
  assert.deepEqual(await page.evaluate(() => window.pixels([352,1601])), [[0,0,255,255],[255,204,0,255]]);
  await page.screenshot({ path: resolve(cache, "two-images.png") });
  await page.getByLabel("上栏高度", { exact: true }).fill("30");
  await page.waitForFunction(() => String(window.pixels([500])[0]) === "0,0,255,255");
  assert.equal(await page.getByLabel("上栏颜色", { exact: true }).count(), 0);
  await page.screenshot({ path: resolve(cache, "image.png") });
  await page.evaluate(() => window.mount({
    top: { ...window.mask.top, enabled: false }, bottom: { ...window.mask.bottom, enabled: false },
  }));
  await page.waitForFunction(() => window.pixels().every(pixel => pixel[1] > pixel[0] + 50));
  await page.screenshot({ path: resolve(cache, "disabled.png") });
  // 这里只验证预览撤除与时间轴移除；工作区点击删除、保存重读由 frame-mask.test.tsx 覆盖。
  // 重新启用再移除整个配置；视频恢复且时间轴不再保留蒙版行。
  await page.evaluate(() => window.mount(window.mask));
  await page.waitForFunction(() => String(window.pixels()[0]) === "14,44,66,255");
  assert.equal(await page.getByRole("button", { name: "编辑蒙版轨道", exact: true }).count(), 1);
  await page.evaluate(() => window.mount(undefined));
  await page.waitForFunction(() => window.pixels().every(pixel => pixel[1] > pixel[0] + 50));
  assert.equal(await page.getByRole("button", { name: "编辑蒙版轨道", exact: true }).count(), 0);
  await page.screenshot({ path: resolve(cache, "removed.png") });
  // 缺图时先让 IMS 播放，恢复后必须从原位置继续，不能只检查按钮或前端时钟。
  await page.evaluate(() => window.mount({
    top: { ...window.mask.top, imageId: "d".repeat(64) }, bottom: { ...window.mask.bottom, enabled: false },
  }));
  await page.getByRole("alert").filter({ hasText: "蒙版图片不存在" }).waitFor();
  await playSdk();
  await page.waitForFunction(() => Number(document.querySelector('input[aria-label="预览进度"]').value) >= 2);
  images.set("d".repeat(64), top);
  await page.getByRole("button", { name: "重试蒙版" }).click();
  await page.waitForFunction(() => String(window.pixels([300])[0]) === "0,0,255,255");
  // 先核对重试后的首个播放位置，再等视频前进，避免从零重播也能通过。
  const resumed = await page.waitForFunction(() => {
    const video = document.querySelector("iframe").contentWindow.maskVideo;
    return !video.paused && !video.seeking && video;
  });
  const at = await resumed.evaluate(video => video.currentTime);
  assert(at >= 1.9, `蒙版恢复后视频跳到了 ${at} 秒`);
  await page.waitForFunction(({ video, at }) => video.currentTime >= at + 0.3, { video: resumed, at }, { timeout: 8000 });
  await page.getByRole("button", { name: "暂停", exact: true }).click();
  // SDK 不可用时，基础视频上的蒙版仍使用同一生成器和完整分辨率。
  await page.route("**/video-editing-websdk/**", route => route.abort());
  await page.goto(`http://localhost:${server.httpServer.address().port}/__frame_mask`);
  await page.waitForFunction(() => window.mount);
  await page.evaluate(() => window.mount({
    top: { ...window.mask.top, gradient: { enabled: true, endColor: "#07101F", direction: "up", range: 100 } },
    bottom: { ...window.mask.bottom, enabled: false },
  }));
  const fallback = page.getByAltText("上下蒙版预览", { exact: true });
  await fallback.waitFor();
  const fallbackPixels = await fallback.evaluate(async image => {
    await image.decode();
    const canvas = document.createElement("canvas"); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const ctx = canvas.getContext("2d"); ctx.drawImage(image, 0, 0);
    return [0,176,352,353,1919].map(y => [...ctx.getImageData(0,y,1,1).data]);
  });
  assert.deepEqual(fallbackPixels, [[7,16,31,255],[11,30,49,255],[14,44,66,255],[0,0,0,0],[0,0,0,0]]);
  await page.screenshot({ path: resolve(cache, "fallback.png") });
  await page.evaluate(() => window.mount({ top: { ...window.mask.top, height: 20, imageId: 'd'.repeat(64) }, bottom: { ...window.mask.bottom, enabled: false } }));
  await page.waitForFunction(async () => {
    const image=document.querySelector('img[alt="上下蒙版预览"]');if(!image)return false;await image.decode();
    const canvas=document.createElement('canvas');canvas.width=1080;canvas.height=1920;const ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);
    return String(ctx.getImageData(10,10,1,1).data)==='255,0,0,128' && String(ctx.getImageData(10,380,1,1).data)==='0,0,255,255';
  });
  await page.screenshot({ path: resolve(cache, "image-fallback.png") });
  await page.evaluate(() => window.mount({ top: { ...window.mask.top, imageId: 'c'.repeat(64) }, bottom: { ...window.mask.bottom, enabled: false } }));
  await page.getByRole("alert").filter({ hasText: "蒙版图片不存在" }).waitFor();
  await fallback.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "播放", exact: true }).click();
  await page.waitForFunction(() => Number(document.querySelector('input[aria-label="预览进度"]').value) >= 0.5);
  await page.screenshot({ path: resolve(cache, "missing-image.png") });
  images.set("c".repeat(64), top);
  await page.getByRole("button", { name: "重试蒙版" }).click();
  await fallback.waitFor();
  const basic = page.getByLabel("基础视频预览", { exact: true });
  assert(await basic.evaluate(video => !video.paused && video.currentTime >= 0.4));
  await page.waitForFunction(() => document.querySelector('video[aria-label="基础视频预览"]').currentTime >= 1);
  console.log("通过：纯色/渐变/图片 PNG 像素、上传与调高、暂停回零、IMS 和基础视频缺图重试续播、透明中部、停用与移除。");
} catch (error) {
  if (page) {
    console.error((await page.locator("body").innerText()).slice(0, 1200));
    console.error("采样", await page.evaluate(() => window.pixels?.()));
    await page.screenshot({ path: resolve(cache, "failed.png") });
  }
  throw error;
} finally {
  imageApi.stop(true);
  await browser?.close();
  await server.close();
}
