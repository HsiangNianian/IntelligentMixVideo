/** 图片蒙版上传、模式切换、草稿与预载入回归；执行 bun run test tests/frame-mask-images.test.tsx，网络和解码均隔离。 */
import { expect, spyOn, test } from "bun:test";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { fromBinary } from "@bufbuild/protobuf";
import { SaveTemplateRequestSchema } from "@/generated/imv/template/v1/template_pb";
import { FrameMaskPanel } from "@/features/templates/FrameMaskPanel";
import { TemplateWorkspace } from "@/features/templates/TemplateWorkspace";
import { frameMaskImage, maskCrop, newFrameMask, type FrameMask } from "@/features/templates/frameMask";
import { useFrameMaskImages } from "@/features/templates/useFrameMaskImages";
import { fetchMock } from "./setup";
import { jsonTemplateResponse, savedTemplate } from "./fixtures";

const first = "a".repeat(64), second = "b".repeat(64);

/** 模拟本地原图完成解码，保留真实的裁剪交互和上传表单。 */
function selectImage(edge: "上栏" | "下栏") {
  const file = new File(["png"], "mask.png", { type: "image/png" });
  fireEvent.change(screen.getByLabelText(`上传${edge}图片`), { target: { files: [file] } });
  const image = screen.getByAltText("蒙版原图");
  Object.defineProperties(image, { naturalWidth: { value: 1080 }, naturalHeight: { value: 721 } });
  fireEvent.load(image);
}

// 横幅可以选择最右端，竖图可以缩放后选到底边，极矮栏也至少保留一行像素。
test("裁剪区域锁定单栏比例且不越过原图", () => {
  expect(maskCrop(1200, 200, 3, 1, { x: 1200, y: -100 })).toEqual({ x: 600, y: 0, width: 600, height: 200 });
  expect(maskCrop(600, 1200, 3, 2, { x: 0, y: 1300 })).toEqual({ x: 0, y: 1100, width: 300, height: 100 });
  expect(maskCrop(100, 50, 540, 5, { x: 50, y: 25 }).height).toBe(1);
});

// 零高度时没有可用的裁剪比例，仍能完整保留原图；取消上传后迟到的成功回执不生效。
test("零高度选图仅允许完整显示，取消请求保留原填充", async () => {
  const mask = newFrameMask(); mask.bottom.height = 0;
  const changed = spyOn({ change: (_value: FrameMask) => {} }, "change");
  let settle!: (response: Response) => void;
  fetchMock.mockReturnValue(new Promise<Response>((resolve) => { settle = resolve; }));
  render(<FrameMaskPanel mask={mask} onChange={changed} onClose={() => {}} onRemove={() => {}} />);
  selectImage("下栏");
  expect(screen.getByRole<HTMLButtonElement>("radio", { name: "裁剪铺满" }).disabled).toBe(true);
  expect(screen.getByRole("radio", { name: "保留整图", checked: true })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "确认上传" }));
  expect(String(fetchMock.mock.calls[0][0])).toEndWith("/template/frame-mask-images/crop");
  const init = fetchMock.mock.calls[0][1]!;
  expect(JSON.parse(String((init.body as FormData).get("crop")))).toEqual({ x: 0, y: 0, width: 1080, height: 721 });
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(init.signal?.aborted).toBe(true);
  await act(async () => settle(Response.json({ imageId: first, cropped: true }, { status: 201 })));
  expect(changed).not.toHaveBeenCalled();
});

// 老服务端对新路径返回 404 或 405，不能重试会忽略选区的旧上传地址。
test.each([404, 405])("缺少裁剪接口时保留原图且不回退上传（%i）", async (status) => {
  const mask = newFrameMask();
  mask.top.imageId = first;
  const changed = spyOn({ change: (_value: FrameMask) => {} }, "change");
  fetchMock.mockResolvedValue(new Response(null, { status }));
  render(<FrameMaskPanel mask={mask} onChange={changed} onClose={() => {}} onRemove={() => {}} />);
  selectImage("上栏");
  fireEvent.click(screen.getByRole("button", { name: "确认上传" }));
  expect((await screen.findByRole("alert")).textContent).toContain("请升级服务端");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(String(fetchMock.mock.calls[0][0])).toEndWith("/template/frame-mask-images/crop");
  expect(changed).not.toHaveBeenCalled();
});

// 上传只改草稿，保存被阻止到上传结束；重开恢复图片，停用保留，切回颜色显式清除。
test("图片上传成功才替换，保存重开并切换填充", async () => {
  spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue();
  let stored = { ...savedTemplate(), frame_mask: newFrameMask() };
  let finishUpload!: (response: Response) => void;
  let saves = 0;
  fetchMock.mockImplementation((async (url, init) => {
    const path = String(url);
    if (path.endsWith("/template/frame-mask-images/crop")) {
      expect((init?.body as FormData).get("file")).toBeInstanceOf(File);
      expect(JSON.parse(String((init?.body as FormData).get("crop")))).toEqual({ x: 0, y: 194, width: 1080, height: 353 });
      return new Promise<Response>((resolve) => { finishUpload = resolve; });
    }
    if (path.includes("/frame-mask-images/")) return new Response(new Blob(["png"]));
    if (init?.method === "POST") {
      saves++;
      const request = fromBinary(SaveTemplateRequestSchema, new Uint8Array(init.body as Uint8Array));
      stored = { ...stored, frame_mask: request.frameMask as FrameMask };
      return jsonTemplateResponse(stored, "save");
    }
    return jsonTemplateResponse(stored, "get");
  }) as typeof fetch);
  const selection = { templateId: stored.template_id };
  let view = render(<TemplateWorkspace selection={selection} onHome={() => {}} />);
  await screen.findByLabelText("模板名称");
  fireEvent.click(screen.getByRole("button", { name: "编辑上下蒙版对象" }));
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "保存模板" });
  selectImage("上栏");
  expect(finishUpload).toBeUndefined();
  fireEvent.keyDown(screen.getByRole("button", { name: "移动裁剪框" }), { key: "ArrowDown", shiftKey: true });
  fireEvent.click(screen.getByRole("button", { name: "确认上传" }));
  expect(save.disabled).toBe(true);
  expect(screen.getByLabelText("上栏颜色")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("上栏高度"), { target: { value: "30" } });
  await act(async () => finishUpload(Response.json({ imageId: first, cropped: true }, { status: 201 })));
  expect(screen.queryByLabelText("上栏颜色")).toBeNull();
  // 缩略图和画布应共用带 CORS 的新地址，旧版无 Origin 的一年缓存不能被预览命中。
  const thumb = screen.getByRole<HTMLImageElement>("img", { name: "上栏图片缩略图" });
  expect(thumb.getAttribute("crossorigin")).toBe("anonymous");
  expect(thumb.src).not.toEndWith(`/frame-mask-images/${first}`);
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === thumb.src)).toBe(true));
  expect(screen.getByLabelText<HTMLInputElement>("上栏高度").value).toBe("30");
  expect(saves).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "保存模板" }));
  await screen.findByText("已保存");
  expect(stored.frame_mask.top).toMatchObject({ imageId: first, imageFit: "cover" });
  view.unmount();
  view = render(<TemplateWorkspace selection={selection} onHome={() => {}} />);
  await screen.findByLabelText("模板名称");
  fireEvent.click(screen.getByRole("button", { name: "编辑上下蒙版对象" }));
  expect(screen.getByRole("img", { name: "上栏图片缩略图" }).style.objectFit).toBe("cover");
  fireEvent.click(screen.getByRole("switch", { name: "启用上栏" }));
  fireEvent.change(screen.getByLabelText("上栏高度"), { target: { value: "0" } });
  fireEvent.click(screen.getByRole("button", { name: "保存模板" }));
  await screen.findByText("已保存");
  expect(stored.frame_mask.top).toMatchObject({ enabled: false, height: 0, imageId: first });
  fireEvent.click(screen.getByRole("radio", { name: "上栏渐变" }));
  expect(screen.queryByRole("img", { name: "上栏图片缩略图" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "保存模板" }));
  await screen.findByText("已保存");
  expect(stored.frame_mask.top.imageId).toBe("");
  expect(stored.frame_mask.top.imageFit).toBeUndefined();
  expect(stored.frame_mask.top.gradient?.enabled).toBe(true);
});

// 取消文件选择、失败和关闭面板均不替换旧图；成功合并最新参数，两个栏可以独立选图。
test("上传失败保留旧图，关闭面板取消并忽略迟到成功", async () => {
  let mask = newFrameMask();
  mask.top.imageId = first;
  let settle!: (response: Response) => void;
  let signal!: AbortSignal;
  fetchMock.mockImplementation((async (_url, init) => {
    signal = init!.signal!;
    return new Promise<Response>((resolve) => { settle = resolve; });
  }) as typeof fetch);
  const changed = spyOn({ change: (next: FrameMask) => { mask = next; } }, "change");
  const uploading = spyOn({ change: (_value: boolean) => {} }, "change");
  const revoke = spyOn(URL, "revokeObjectURL");
  const view = render(<FrameMaskPanel mask={mask} onChange={changed} onClose={() => {}} onRemove={() => {}} onUploadingChange={uploading} />);
  fireEvent.change(screen.getByLabelText("上传上栏图片"), { target: { files: [] } });
  selectImage("上栏");
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(fetchMock).not.toHaveBeenCalled();
  expect(revoke).toHaveBeenCalled();
  selectImage("上栏");
  fireEvent.click(screen.getByRole("button", { name: "确认上传" }));
  await act(async () => settle(Response.json({ detail: "只支持静态图片" }, { status: 422 })));
  expect((await screen.findByRole("alert")).textContent).toContain("只支持静态图片");
  fireEvent.click(screen.getByRole("button", { name: "确认上传" }));
  await act(async () => settle(Response.json({ imageId: second }, { status: 201 })));
  expect(screen.getByRole("alert").textContent).toContain("服务端未确认裁剪区域");
  expect(changed).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  selectImage("下栏");
  fireEvent.click(screen.getByRole("radio", { name: "保留整图" }));
  fireEvent.click(screen.getByRole("button", { name: "确认上传" }));
  const body = fetchMock.mock.calls.at(-1)?.[1]?.body as FormData;
  expect(JSON.parse(String(body.get("crop")))).toEqual({ x: 0, y: 0, width: 1080, height: 721 });
  await act(async () => settle(Response.json({ imageId: second, cropped: true }, { status: 201 })));
  expect(mask.top.imageId).toBe(first);
  expect(mask.bottom).toMatchObject({ imageId: second, imageFit: "contain" });
  changed.mockClear();
  selectImage("上栏");
  fireEvent.click(screen.getByRole("button", { name: "确认上传" }));
  view.unmount();
  expect(signal.aborted).toBe(true);
  await act(async () => settle(Response.json({ imageId: second, cropped: true }, { status: 201 })));
  expect(changed).not.toHaveBeenCalled();
  expect(uploading).toHaveBeenLastCalledWith(false);
});

// 调高不重复读取；缺图显式失败，停用不读取，旧请求不能覆盖新引用。
test("图片预载入按引用复用，切换取消旧请求且失败可重试", async () => {
  spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue();
  const revoke = spyOn(URL, "revokeObjectURL");
  fetchMock.mockResolvedValue(new Response(new Blob(["png"])));
  const mask = newFrameMask(); mask.top.imageId = first;
  const { result, rerender } = renderHook(({ value, attempt }) => useFrameMaskImages(value, 1920, attempt), { initialProps: { value: mask, attempt: 0 } });
  await waitFor(() => expect(result.current.ready).toBe(true));
  const count = fetchMock.mock.calls.length;
  rerender({ value: { ...mask, top: { ...mask.top, height: 40 } }, attempt: 0 });
  expect(result.current.ready).toBe(true);
  expect(fetchMock.mock.calls.length).toBe(count);
  expect(revoke).toHaveBeenCalled();
  let settle!: (response: Response) => void;
  let pendingSignal!: AbortSignal;
  fetchMock.mockImplementation((async (_url, init) => {
    pendingSignal = init!.signal!;
    return new Promise<Response>((resolve) => { settle = resolve; });
  }) as typeof fetch);
  rerender({ value: { ...mask, top: { ...mask.top, imageId: second } }, attempt: 0 });
  await waitFor(() => expect(settle).toBeDefined());
  rerender({ value: { ...mask, top: { ...mask.top, enabled: false } }, attempt: 0 });
  expect(pendingSignal.aborted).toBe(true);
  await act(async () => settle(new Response(new Blob(["old"]))));
  expect(result.current.images.has(second)).toBe(false);
  fetchMock.mockResolvedValue(Response.json({ detail: "蒙版图片不存在" }, { status: 404 }));
  rerender({ value: { ...mask, top: { ...mask.top, imageId: second } }, attempt: 0 });
  await waitFor(() => expect(result.current.error).toContain("蒙版图片不存在"));
  expect(result.current.ready).toBe(false);
  rerender({ value: { ...mask, top: { ...mask.top, enabled: false } }, attempt: 0 });
  expect(result.current.ready).toBe(true);
  fetchMock.mockResolvedValue(new Response(new Blob(["png"])));
  rerender({ value: mask, attempt: 1 });
  await waitFor(() => expect(result.current.ready).toBe(true));
  expect(result.current.error).toBe("");
});

// 调整栏高后按新比例取景，完整模式居中留透明边；缺少适配方式的旧模板保留原来布局。
test("蒙版预览按栏高等比取景或保留整图，兼容旧图", () => {
  const draw = spyOn({ drawImage: (..._args: unknown[]) => {} }, "drawImage");
  const fill = spyOn({ fillRect: (..._args: unknown[]) => {} }, "fillRect");
  spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: draw, fillRect: fill } as unknown as CanvasRenderingContext2D);
  spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,test");
  const image = new Image();
  Object.defineProperties(image, { naturalWidth: { value: 90 }, naturalHeight: { value: 160 } });
  const mask = newFrameMask(); mask.top.imageId = first; mask.top.height = 20; mask.bottom.enabled = false;
  frameMaskImage(mask, 1080, 1920, new Map([[first, image]]));
  expect(draw).toHaveBeenCalledWith(image, 0, 0, 1080, 384);
  mask.top.imageFit = "cover";
  mask.bottom = { ...mask.top, imageFit: "contain" };
  frameMaskImage(mask, 1080, 1920, new Map([[first, image]]));
  expect(draw).toHaveBeenCalledWith(image, 0, 64, 90, 32, 0, 0, 1080, 384);
  expect(draw).toHaveBeenCalledWith(image, 0, 0, 90, 160, 432, 1536, 216, 384);
  expect(fill).not.toHaveBeenCalled();
  expect(() => frameMaskImage(mask, 1080, 1920)).toThrow("蒙版图片尚未读取");
});
