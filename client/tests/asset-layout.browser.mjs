/** 资产卡片与模板网格的真实 CSS 回归：隔离 API，检查字效预览、管理按钮、其他资产单列布局与模板封面按视口读取。执行 bun tests/asset-layout.browser.mjs。 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const screenshots = mkdtempSync(join(tmpdir(), "imv-asset-layout-"));
const html = `<!doctype html><html><body><div id="root"></div><script type="module">
import React from 'react';
import {createRoot} from 'react-dom/client';
import {Tooltip} from 'radix-ui';
import {SpriteCatalog} from '/src/features/templates/SpritePanels.tsx';
import {TemplateCollection} from '/src/features/templates/TemplateHome.tsx';
import '/src/styles/globals.css';
import '/src/features/templates/template-workspace.css';
const root=createRoot(document.getElementById('root'));
const assets=[['portrait',1080,1920],['landscape',1920,1080]].map(([id,width,height])=>({
  id,name:id,kind:1,seconds:3,aspect:width/height,width,height,fps:30,
  box:{x:0,y:0,width,height},parameters:[],bilingual:true,lines:4,
}));
assets.push({...assets[0],id:'detail',name:'窄幅字效',box:{x:60,y:840,width:960,height:240}});
assets.push(...assets.slice(0,2).map(asset=>({...asset,id:'filter-'+asset.id,name:'滤镜-'+asset.id,kind:2,bilingual:false})));
window.added=[];
window.showAssets=(width)=>root.render(React.createElement(Tooltip.Provider,null,
  React.createElement('main',{className:'template-workspace',style:{width}},
    React.createElement(SpriteCatalog,{catalog:{assets,error:'',refresh(){}},placed:new Set(['portrait']),onAdd:asset=>window.added.push(asset.id)}))));
window.showTemplates=()=>root.render(React.createElement(Tooltip.Provider,null,
  React.createElement(TemplateCollection,{onCreate(){},onSelect(){},collection:{loading:false,error:'',refresh(){},
    templates:Array.from({length:60},(_,i)=>({template_id:'scroll-'+i,name:'滚动 '+i,description:'',updated_at:'2026-12-01',track_count:1,
      cover:{url:'https://images.test/'+i,source:'builtin',revision:'a',publishedRevision:'a'}}))}})));
window.showAssets(300);
</script></body></html>`;
const server = await createServer({ server: { host: "127.0.0.1", port: 0, open: false }, plugins: [{
  name: "asset-layout-test-page",
  configureServer(vite) {
    vite.middlewares.use("/__asset_layout_test", async (_req, res, next) => {
      try {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(await vite.transformIndexHtml("/__asset_layout_test", html));
      } catch (error) { next(error); }
    });
  },
}] });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ ...(process.env.IMV_CHROME_PATH ? { executablePath: process.env.IMV_CHROME_PATH } : { channel: "chrome" }), headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(10_000);
  const errors = [], failures = [], covers = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/**", route => route.fulfill({ status: 404 }));
  await page.route("**/api/sprites/*/preview**", route => route.fulfill({ contentType: "text/html", body: `<html><style>html,body{margin:0;height:100%;background:transparent}</style><script>parent.postMessage({type:'imv-preview-ready',channel:location.hash.slice(1),sync:true},'*')</script></html>` }));
  await page.route("**/template/*/cover", route => {
    covers.push(route.request().url());
    return route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==", "base64") });
  });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__asset_layout_test`);
  /** 汇总独立布局问题，让一次基线运行能复现所有几何回归。 */
  async function check(name, inspect) {
    try { await inspect(); } catch (error) { failures.push(`${name}: ${error.message}`); }
  }
  // 场景：按不同栏宽显示无标题网格，完整画布可见，带内容框的字效放大到卡片宽度。
  for (const width of [240, 252, 300, 420]) {
    await page.evaluate(value => window.showAssets(value), width);
    await page.getByRole("button", { name: "添加 AI 资产：portrait", exact: true }).waitFor();
    // 切换栏宽时 React 会复用旧卡片，等新宽度生效且首张卡片的悬停位移结束后再测量。
    await page.waitForFunction(target => {
      const panel = document.querySelector("main.template-workspace");
      return panel?.clientWidth === target && panel.querySelector(".template-asset-card")?.getAnimations().length === 0;
    }, width);
    for (const [name, aspect] of [["portrait", 9 / 16], ["landscape", 16 / 9]]) {
      const frame = page.locator(`iframe[title="AI 资产封面：${name}"]`);
      await frame.waitFor({ state: "visible" });
      await check(`${width}px ${name} 画布完整`, async () => {
        const { box, slot } = await frame.evaluate(element => ({ box: element.getBoundingClientRect().toJSON(), slot: element.parentElement.parentElement.getBoundingClientRect().toJSON() }));
        assert.ok(Math.abs(box.width / box.height - aspect) < 0.01);
        assert.ok(box.x >= slot.x - 1 && box.y >= slot.y - 1 && box.right <= slot.right + 1 && box.bottom <= slot.bottom + 1, JSON.stringify({ box, slot }));
      });
    }
    const cards = page.getByRole("button", { name: /^添加 AI 资产：/ });
    const first = await cards.nth(0).boundingBox(), second = await cards.nth(1).boundingBox();
    // 不依赖悬停或更多菜单。最窄素材栏也能直接点到完整的气泡字按钮。
    const bubble = page.getByRole("button", { name: "加为气泡字：portrait" });
    const shortcut = await bubble.boundingBox();
    assert.ok(shortcut.y >= first.y + first.height && shortcut.width <= first.width + 1);
    assert.ok(await bubble.evaluate(button => button.scrollWidth <= button.clientWidth));
    assert.equal(first.y, second.y);
    assert.ok(second.x >= first.x + first.width);
    assert.equal(await cards.first().innerText(), "");
    const detail = page.locator('iframe[title="AI 资产封面：窄幅字效"]');
    await detail.waitFor({ state: "visible" });
    assert.equal(new URL(await detail.getAttribute("src")).searchParams.get("overlay"), "true");
    const preview = await detail.boundingBox(), tile = await cards.nth(2).boundingBox();
    assert.ok(Math.abs(preview.width * 960 / 1080 - (tile.width - 2)) < 1);
    assert.ok(Math.abs(preview.y + preview.height / 2 - tile.y - tile.height / 2) < 1);
    await page.screenshot({ path: join(screenshots, `assets-${width}.png`) });
    // 场景：默认窗口的素材栏宽约 252px，悬停后点击中心只添加一次，不打开重命名弹窗。
    if (width === 252) {
      const x = first.x + first.width / 2, y = first.y + first.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.click(x, y);
      assert.deepEqual(await page.evaluate(() => window.added), ["portrait"]);
      assert.equal(await page.getByRole("dialog").count(), 0);
      await page.mouse.click(700, 100);
    }
  }
  // 场景：管理操作在悬停或聚焦时显示，使用中的字效不能误删。
  const portrait = page.getByRole("button", { name: "添加 AI 资产：portrait" });
  const manage = page.getByRole("button", { name: "管理资产：portrait" });
  const opacity = () => manage.evaluate(button => getComputedStyle(button).opacity);
  assert.equal(await opacity(), "0");
  await portrait.hover();
  assert.equal(await opacity(), "1");
  await page.mouse.move(700, 100);
  await portrait.focus();
  assert.equal(await opacity(), "1");
  await manage.press("Enter");
  assert.ok(await page.getByRole("button", { name: "删除 AI 资产：portrait" }).isDisabled());
  await page.getByRole("button", { name: "重命名 AI 资产：portrait" }).click();
  await page.getByRole("dialog", { name: "重命名 AI 资产" }).waitFor();
  await page.getByRole("button", { name: "取消" }).click();

  // 场景：纵向分类只按上下键移动焦点；选择资产仍只调用添加动作一次。
  const categories = page.getByRole("radiogroup", { name: "AI 资产分类" });
  const title = categories.getByRole("radio", { name: "标题字效", exact: true });
  await title.focus();
  await title.press("ArrowDown");
  await page.waitForFunction(() => document.activeElement?.textContent.startsWith("字幕字效"));
  await check("纵向分类忽略横向键", async () => {
    const subtitle = categories.getByRole("radio", { name: "字幕字效", exact: true });
    await subtitle.press("ArrowRight");
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(await subtitle.evaluate(element => element === document.activeElement));
  });
  await page.getByRole("button", { name: "添加 AI 资产：landscape" }).click();
  assert.deepEqual(await page.evaluate(() => window.added), ["portrait", "landscape"]);

  // 场景：滤镜继续显示名称和规格，保留单列操作空间。
  await categories.getByRole("radio", { name: "滤镜", exact: true }).click();
  const filters = page.getByRole("button", { name: /^添加 AI 资产：滤镜/ });
  assert.match(await filters.first().innerText(), /滤镜-portrait/);
  const first = await filters.nth(0).boundingBox(), second = await filters.nth(1).boundingBox();
  assert.equal(first.x, second.x);
  assert.ok(second.y >= first.y + first.height);

  // 场景：模板网格展示全部记录，首屏不下载远处图片，滚动后释放离屏封面。
  await page.evaluate(() => window.showTemplates());
  const grid = page.getByRole("region", { name: "全部模板" });
  await grid.locator("img").first().waitFor();
  assert.equal(await grid.getByRole("button", { name: /^选择模板：/ }).count(), 60);
  await check("首屏不预取全部封面", async () => {
    assert.ok(covers.length > 0 && covers.length < 60, `封面请求数 ${covers.length}`);
    assert.equal(covers.some(url => url.includes("/scroll-59/")), false);
  });
  await grid.getByRole("button", { name: "选择模板：滚动 59", exact: true }).scrollIntoViewIfNeeded();
  await grid.getByRole("button", { name: "选择模板：滚动 59", exact: true }).locator("img").waitFor();
  await check("离屏模板释放图片", async () => {
    await page.waitForFunction(() => !document.querySelector('[data-template-id="scroll-0"] img'), undefined, { timeout: 2000 });
  });
  await page.screenshot({ path: join(screenshots, "templates-scrolled.png") });
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
  console.log(`PASS: 字效透明网格、完整画布、悬停与键盘操作、滤镜列表及模板封面按视口加载。截图：${screenshots}`);
} finally {
  await browser?.close();
  await server.close();
}
