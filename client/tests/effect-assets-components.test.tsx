/** 资产组件核心测试：使用真实目录验证所选资产与文字对象传递；执行 bun run test。 */
import { expect, test } from "bun:test";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { AppliedEffects, EffectAssets } from "@/features/templates/EffectAssets";
import { defaultEditor, newDraft, type EffectAsset, type TextRole } from "@/features/templates/model";
import { readCatalog } from "@/features/templates/sdk";
import { addTrack } from "@/features/templates/tracks";

// 场景：转场存储顺序与编号不同，画面对象按编号展示，点击后仍选择对应对象。
test("画面对象按转场编号升序展示", () => {
  const catalog = readCatalog();
  const asset = catalog.find((item) => item.category === "transition/normal")!;
  let draft = newDraft();
  for (const boundary of [2, 1, 4, 3, 5]) draft = addTrack(draft, asset, "transition", undefined, boundary).draft;
  const originalIds = draft.tracks.map((track) => track.id);
  const selections: string[] = [];
  render(<AppliedEffects draft={draft} catalog={catalog} selected={null} onSelect={(id) => selections.push(id)} />);
  const buttons = screen.getAllByRole("button");
  expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
    "编辑顶部标题", "编辑底部字幕", "编辑镜头转场 1", "编辑镜头转场 2", "编辑镜头转场 3", "编辑镜头转场 4", "编辑镜头转场 5",
  ]);
  fireEvent.click(buttons[2]);
  expect(selections).toEqual([draft.tracks.find((track) => track.transition_boundary === 1)!.id]);
  expect(draft.tracks.map((track) => track.id)).toEqual(originalIds);
});

// 场景：标题和字幕资产搜索均不提供停用花字，其他花字仍可选择。
test.each(["title", "subtitle"] as const)("%s 资产列表排除停用花字", (target) => {
  const catalog = readCatalog();
  expect(catalog.some((asset) => asset.id === "flower/CS0003-000002")).toBe(true);
  render(<EffectAssets catalog={catalog} textTarget={target}
    onTextTarget={() => {}} onAsset={() => {}} />);
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索特效" }), { target: { value: "CS0003-000002" } });
  expect(screen.queryByRole("button", { name: /应用花字/ })).toBeNull();
  expect(screen.getByText("没有匹配的特效")).toBeTruthy();
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索特效" }), { target: { value: "CS0003-000001" } });
  expect(screen.getByRole("button", { name: /应用花字/ })).toBeTruthy();
});

// 场景：封面正常时只展示图片，加载失败后显示名称且仍能选择。
test.each(["flower", "bubble"] as const)("%s 卡片在封面失效后显示名称", (category) => {
  const asset = { ...readCatalog().find((item) => item.category === category)!, preview_url: "data:image/png;base64,AA==" };
  const selected: EffectAsset[] = [];
  render(<EffectAssets catalog={[asset]} textTarget="title" onTextTarget={() => {}} onAsset={(value) => selected.push(value)} />);
  if (category === "bubble") fireEvent.click(screen.getByRole("radio", { name: "气泡" }));
  const button = screen.getByRole("button", { name: `应用${category === "flower" ? "花字" : "气泡"}：${asset.name}` });
  expect(button.textContent).toBe("");
  fireEvent.error(button.querySelector("img")!);
  expect(button.textContent).toBe(asset.name);
  fireEvent.click(button);
  expect(selected).toEqual([asset]);
});

// 场景：随包目录没有封面时，用户能通过名称或编号区分两项。
test("无封面花字显示名称，缺少名称时显示编号", () => {
  const flower = readCatalog().find(item => item.category === "flower")!;
  const catalog = [{ ...flower, name: "描边", preview_url: "" },
    { ...flower, id: "flower/F2", name: "", effect_id: "F2", preview_url: "" }];
  render(<EffectAssets catalog={catalog} textTarget="title" onTextTarget={() => {}} onAsset={() => {}} />);
  expect(screen.getAllByRole("button", { name: /^应用花字：/ }).map(button => button.textContent)).toEqual(["描边", "F2"]);
});

// 场景：顶部搜索在分类切换时保留输入，特效网格只显示当前分类的匹配项。
test("资产分类切换保留顶部搜索并筛选特效", () => {
  const catalog = readCatalog();
  const filter = catalog.find((asset) => asset.category === "filter")!;
  render(<EffectAssets catalog={catalog} textTarget="title" onTextTarget={() => {}} onAsset={() => {}} />);
  const search = screen.getByRole("searchbox", { name: "搜索特效" });
  const categories = screen.getByRole("radiogroup", { name: "资产分类" });
  expect(search.compareDocumentPosition(categories) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.change(search, { target: { value: filter.name } });
  expect(screen.getByText("没有匹配的特效")).toBeTruthy();
  fireEvent.click(screen.getByRole("radio", { name: /滤镜/ }));
  expect(search.getAttribute("value")).toBe(filter.name);
  expect(screen.getByRole("button", { name: `应用滤镜：${filter.name}` })).toBeTruthy();
});

// 场景：选择字幕后点击真实目录资产，组件输出对应资产和字幕目标。
test("资产组件传递所选资产与文字对象", async () => {
  const catalog = readCatalog();
  const selections: { asset: EffectAsset; role: TextRole }[] = [];
  /** 使用受控目标接收选择结果，资产应用规则由纯函数测试覆盖。 */
  function Assets() {
    const [target, setTarget] = useState<TextRole>("title");
    return <EffectAssets editor={defaultEditor} catalog={catalog} textTarget={target}
      onTextTarget={setTarget} onAsset={(asset, role) => selections.push({ asset, role })} />;
  }
  render(<Assets />);
  fireEvent.keyDown(screen.getByRole("combobox", { name: "应用到" }), { key: "ArrowDown" });
  fireEvent.keyDown(await screen.findByRole("option", { name: "底部字幕" }), { key: "Enter" });
  const asset = catalog.find((item) => item.category === "flower")!;
  fireEvent.click(screen.getByRole("button", { name: `应用花字：${asset.name}` }));
  expect(selections).toEqual([{ asset, role: "subtitle" }]);
});
