/** 分镜口播、自由时长与端侧镜头排序面板：管理分镜文案/秒数、公网/本地秒传素材分组，生成并勾选多套排序方案。 */
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { toast } from "sonner";
import { Loader2, Plus, Shuffle, Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  MaterialUploadError,
  SUPPORTED_MATERIAL_ACCEPT,
  mergeUniqueUrls,
  uploadLocalMaterials,
} from "./materialUploader";
import {
  parseAssetUrls,
  planShots,
  type ShotAsset,
  type ShotGroup,
  type ShotMatch,
  type StoryboardShot,
} from "./shotArrange";
import { randomPlan, samePlan } from "./shotPlans";

export interface RawAssetGroup {
  id: string;
  name: string;
  urlsText: string;
}

interface StoryboardPanelProps {
  serviceBase: string;
  shots: StoryboardShot[];
  onChangeShots: (next: StoryboardShot[]) => void;
  rawGroups: RawAssetGroup[];
  onChangeRawGroups: Dispatch<SetStateAction<RawAssetGroup[]>>;
  selectedPlans: ShotAsset[][];
  onChangeSelectedPlans: (next: ShotAsset[][]) => void;
  timingError: string;
  totalSeconds: number;
  disabled?: boolean;
  onLog?: (line: string) => void;
}

const PAGE_SIZE = 6n;

/** 识别资产在方案比对中的唯一键。 */
const assetKey = (item: ShotAsset) => item.url;

/** 端侧分镜排序交互区：不固定镜数与时长，全部在客户端本地计算排列并供批量复用同一 overlayUrl。 */
export function StoryboardPanel({
  serviceBase,
  shots,
  onChangeShots,
  rawGroups,
  onChangeRawGroups,
  selectedPlans,
  onChangeSelectedPlans,
  timingError,
  totalSeconds,
  disabled = false,
  onLog,
}: StoryboardPanelProps) {
  const [mode, setMode] = useState<"balanced" | "all">("balanced");
  const [pageStart, setPageStart] = useState(0n);
  const [uploadingGroupId, setUploadingGroupId] = useState<string | null>(null);
  const [groupNotice, setGroupNotice] = useState<Record<string, {
    text: string; isError?: boolean; retryFiles?: File[];
  }>>({});
  const uploadRef = useRef<AbortController | null>(null);
  const fileInputsRef = useRef<Record<string, HTMLInputElement | null>>({});

  // 离开面板或切换服务时停止旧上传，不跨服务保留待重试的文件。
  useEffect(() => {
    setUploadingGroupId(null);
    setGroupNotice({});
    return () => {
      uploadRef.current?.abort();
      uploadRef.current = null;
    };
  }, [serviceBase]);

  /** 只追加到最新状态中同 ID 的组，保留等待期间的其他修改，重新计算可选方案。 */
  function appendUrls(groupId: string, urls: string[]) {
    if (!urls.length) return;
    onChangeRawGroups((current) => current.map((item) =>
      item.id === groupId ? { ...item, urlsText: mergeUniqueUrls(item.urlsText, urls) } : item,
    ));
    onChangeSelectedPlans([]);
  }

  /** 秒传查重后上传缺失项，失败也保留成功链接，只向用户提供未完成文件的重试。 */
  async function handleLocalFiles(groupId: string, groupName: string, files: File[]) {
    if (!files.length || uploadRef.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    uploadRef.current = controller;
    setUploadingGroupId(groupId);
    setGroupNotice((prev) => ({ ...prev, [groupId]: { text: `准备处理 ${files.length} 个本地素材...` } }));
    try {
      const batch = await uploadLocalMaterials(files, serviceBase, (text) => {
        if (!signal.aborted) setGroupNotice((prev) => ({ ...prev, [groupId]: { text } }));
      }, signal);
      if (signal.aborted) return;
      appendUrls(groupId, batch.urls);
      const summaryText = `已处理 ${batch.stats.total} 个素材：秒传复用 ${batch.stats.reused} 个，新上传 ${batch.stats.uploaded} 个`;
      setGroupNotice((prev) => ({ ...prev, [groupId]: { text: summaryText } }));
      onLog?.(`「${groupName}」${summaryText}`);
    } catch (error) {
      if (signal.aborted) return;
      const msg = error instanceof Error ? error.message : String(error);
      const partial = error instanceof MaterialUploadError ? error : null;
      if (partial) appendUrls(groupId, partial.completedUrls);
      setGroupNotice((prev) => ({
        ...prev, [groupId]: { text: msg, isError: true, retryFiles: partial?.remaining },
      }));
      onLog?.(`「${groupName}」本地素材上传失败: ${msg}`);
    } finally {
      if (uploadRef.current === controller) {
        uploadRef.current = null;
        setUploadingGroupId(null);
        const input = fileInputsRef.current[groupId];
        if (input) input.value = "";
      }
    }
  }

  const groups = useMemo<ShotGroup<ShotAsset>[]>(
    () => rawGroups.map((item) => ({ name: item.name, items: parseAssetUrls(item.urlsText) })),
    [rawGroups],
  );

  // 仅依赖分组和镜头绑定，编辑口播文案或秒数时不重算排序方案。
  const matchSignature = JSON.stringify(shots.map((s) => s.match));
  const matches = useMemo<ShotMatch[]>(() => JSON.parse(matchSignature), [matchSignature]);

  const planState = useMemo(() => {
    try {
      const planner = planShots(groups, matches, mode);
      return { planner, error: "" };
    } catch (error) {
      return { planner: null, error: error instanceof Error ? error.message : String(error) };
    }
  }, [groups, matches, mode]);

  const planner = planState.planner;
  const effectiveStart = planner && pageStart < planner.total ? pageStart : 0n;
  const visibleRows = useMemo(() => {
    if (!planner) return [] as { index: bigint; items: ShotAsset[] }[];
    const rows: { index: bigint; items: ShotAsset[] }[] = [];
    for (let i = 0n; i < PAGE_SIZE && effectiveStart + i < planner.total; i += 1n) {
      const idx = effectiveStart + i;
      rows.push({ index: idx, items: planner.at(idx) });
    }
    return rows;
  }, [planner, effectiveStart]);

  /** 新增一个自由分镜行，并清空与新镜数不再匹配的已选方案。 */
  function addShot() {
    const nextGroup = groups.length > 0 ? Math.min(shots.length, groups.length - 1) : -1;
    onChangeShots([
      ...shots,
      { id: crypto.randomUUID(), text: "", seconds: "2", match: { group: nextGroup } },
    ]);
    if (selectedPlans.length > 0) onChangeSelectedPlans([]);
  }

  /** 新增一个公网素材分组。 */
  function addGroup() {
    onChangeRawGroups([
      ...rawGroups,
      { id: crypto.randomUUID(), name: `镜头组 ${rawGroups.length + 1}`, urlsText: "" },
    ]);
  }

  /** 勾选或取消勾选一套排序方案进入待提交批次。 */
  function togglePlan(plan: ShotAsset[]) {
    const exists = selectedPlans.some((item) => samePlan(item, plan, assetKey));
    if (exists) {
      onChangeSelectedPlans(selectedPlans.filter((item) => !samePlan(item, plan, assetKey)));
    } else {
      onChangeSelectedPlans([...selectedPlans, plan]);
    }
  }

  /** 随机抽取一套与当前已选批次重合度最低的新方案并加入待提交列表。 */
  function pickRandomPlan() {
    if (!planner || planner.total === 0n) return;
    const current = visibleRows[0]?.items ?? [];
    const chosenIndex = randomPlan(planner, current, selectedPlans, assetKey);
    if (chosenIndex === null) {
      toast("当前组合方式下的方案已全部勾选");
      return;
    }
    const chosen = planner.at(chosenIndex);
    setPageStart((chosenIndex / PAGE_SIZE) * PAGE_SIZE);
    onChangeSelectedPlans([...selectedPlans, chosen]);
  }

  return (
    <div className="space-y-4 rounded-lg border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium text-fg">分镜口播、自由时长与端侧镜头排序</h2>
          <p className="text-xs text-fg-muted">
            用户自由定义镜数、每镜口播与秒数（当前总时长 {totalSeconds.toFixed(1)}s），驱动端侧逐镜字幕渲染并本地生成多套镜头排列方案。
          </p>
        </div>
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="outline" onClick={addShot} disabled={disabled}>
            <Plus className="size-3.5" />
            添加分镜
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={addGroup} disabled={disabled}>
            <Plus className="size-3.5" />
            添加素材组
          </Button>
        </div>
      </div>

      <div className="space-y-2">
        <Label className="text-xs text-fg-muted">分镜列表（每镜口播将按对应秒数区间动态驱动端侧字幕）</Label>
        {shots.map((shot, idx) => {
          const boundGroup = groups[shot.match.group];
          return (
            <div key={shot.id} className="grid gap-2 rounded-md border border-line bg-canvas p-2.5 sm:grid-cols-[44px_1fr_84px_140px_140px_36px]">
              <span className="flex items-center text-xs font-medium text-fg-muted">镜 {idx + 1}</span>
              <Input
                aria-label={`第 ${idx + 1} 镜口播`}
                placeholder="输入本镜字幕口播（可留空）"
                value={shot.text}
                disabled={disabled}
                onChange={(e) => {
                  const next = shots.slice();
                  next[idx] = { ...shot, text: e.target.value };
                  onChangeShots(next);
                }}
              />
              <Input
                aria-label={`第 ${idx + 1} 镜时长`}
                placeholder="秒"
                value={shot.seconds}
                disabled={disabled}
                onChange={(e) => {
                  const next = shots.slice();
                  next[idx] = { ...shot, seconds: e.target.value };
                  onChangeShots(next);
                }}
              />
              <select
                aria-label={`第 ${idx + 1} 镜素材组`}
                className="h-9 rounded-md border border-input bg-canvas px-2 text-xs text-fg"
                value={shot.match.group}
                disabled={disabled}
                onChange={(e) => {
                  const next = shots.slice();
                  next[idx] = { ...shot, match: { group: Number(e.target.value) } };
                  onChangeShots(next);
                  if (selectedPlans.length > 0) onChangeSelectedPlans([]);
                }}
              >
                <option value={-1}>未绑定素材组</option>
                {groups.map((g, gIdx) => (
                  <option key={rawGroups[gIdx].id} value={gIdx}>
                    {g.name}（{g.items.length}）
                  </option>
                ))}
              </select>
              <select
                aria-label={`第 ${idx + 1} 镜锁定素材`}
                className="h-9 rounded-md border border-input bg-canvas px-2 text-xs text-fg"
                value={shot.match.fixed ?? -1}
                disabled={disabled || !boundGroup || boundGroup.items.length === 0}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  const next = shots.slice();
                  next[idx] = { ...shot, match: { group: shot.match.group, ...(val >= 0 ? { fixed: val } : {}) } };
                  onChangeShots(next);
                  if (selectedPlans.length > 0) onChangeSelectedPlans([]);
                }}
              >
                <option value={-1}>自动轮换</option>
                {(boundGroup?.items ?? []).map((asset, aIdx) => (
                  <option key={asset.id} value={aIdx}>
                    锁定：{asset.label}
                  </option>
                ))}
              </select>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={`删除第 ${idx + 1} 镜`}
                disabled={disabled || shots.length <= 1}
                onClick={() => {
                  onChangeShots(shots.filter((_, i) => i !== idx));
                  if (selectedPlans.length > 0) onChangeSelectedPlans([]);
                }}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          );
        })}
        {timingError ? <p className="text-xs text-destructive">{timingError}</p> : null}
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        {rawGroups.map((raw, gIdx) => (
          <div key={raw.id} className="space-y-1.5 rounded-md border border-line bg-canvas p-3">
            <div className="flex items-center gap-2">
              <Input
                aria-label={`素材组 ${gIdx + 1} 名称`}
                value={raw.name}
                disabled={disabled}
                onChange={(e) => {
                  const next = rawGroups.slice();
                  next[gIdx] = { ...raw, name: e.target.value };
                  onChangeRawGroups(next);
                }}
              />
              <span className="shrink-0 text-xs text-fg-muted">{groups[gIdx]?.items.length ?? 0} 条</span>
              <input
                ref={(el) => { fileInputsRef.current[raw.id] = el; }}
                type="file"
                multiple
                accept={SUPPORTED_MATERIAL_ACCEPT}
                aria-label={`上传素材组 ${gIdx + 1} 本地素材`}
                className="hidden"
                onChange={(e) => void handleLocalFiles(raw.id, raw.name, Array.from(e.target.files ?? []))}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled || uploadingGroupId !== null}
                onClick={() => fileInputsRef.current[raw.id]?.click()}
              >
                {uploadingGroupId === raw.id ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
                本地上传
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={`删除素材组 ${gIdx + 1}`}
                disabled={disabled || rawGroups.length <= 1}
                onClick={() => {
                  if (uploadingGroupId === raw.id) {
                    uploadRef.current?.abort();
                    uploadRef.current = null;
                    setUploadingGroupId(null);
                  }
                  setGroupNotice((prev) => {
                    const next = { ...prev };
                    delete next[raw.id];
                    return next;
                  });
                  const nextGroups = rawGroups.filter((_, i) => i !== gIdx);
                  onChangeRawGroups(nextGroups);
                  onChangeShots(
                    shots.map((shot) => ({
                      ...shot,
                      match:
                        shot.match.group === gIdx
                          ? { group: -1 }
                          : shot.match.group > gIdx
                            ? { ...shot.match, group: shot.match.group - 1 }
                            : shot.match,
                    })),
                  );
                  if (selectedPlans.length > 0) onChangeSelectedPlans([]);
                }}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
            <Textarea
              aria-label={`素材组 ${gIdx + 1} 链接`}
              rows={3}
              placeholder={"支持点击上方「本地上传」（自动 SHA-256 秒传去重），或每行粘贴公网直链：\nhttps://oss.joyfile.net/.../clip1.mp4"}
              value={raw.urlsText}
              disabled={disabled || uploadingGroupId === raw.id}
              onChange={(e) => {
                const nextText = e.target.value;
                const oldItems = groups[gIdx]?.items ?? [];
                const newItems = parseAssetUrls(nextText);
                const next = rawGroups.slice();
                next[gIdx] = { ...raw, urlsText: nextText };
                onChangeRawGroups(next);
                // 列表增删时按原锁定直链重新映射下标，避免锁定素材静默漂移到下一条。
                let changedShots = false;
                const nextShots = shots.map((shot) => {
                  if (shot.match.group !== gIdx || shot.match.fixed === undefined) return shot;
                  const pinnedUrl = oldItems[shot.match.fixed]?.url;
                  const remapped = pinnedUrl ? newItems.findIndex((item) => item.url === pinnedUrl) : -1;
                  const nextFixed = remapped >= 0 ? remapped : undefined;
                  if (nextFixed === shot.match.fixed) return shot;
                  changedShots = true;
                  return { ...shot, match: { group: gIdx, fixed: nextFixed } };
                });
                if (changedShots) onChangeShots(nextShots);
                if (selectedPlans.length > 0) onChangeSelectedPlans([]);
              }}
            />
            {groupNotice[raw.id] ? (
              <p className={`text-[11px] ${groupNotice[raw.id].isError ? "text-destructive" : "text-fg-muted"}`}>
                {groupNotice[raw.id].text}
              </p>
            ) : null}
            {groupNotice[raw.id]?.retryFiles?.length ? (
              <Button type="button" size="sm" variant="outline" disabled={disabled || uploadingGroupId !== null}
                onClick={() => void handleLocalFiles(raw.id, raw.name, groupNotice[raw.id].retryFiles!)}>
                重试未完成的 {groupNotice[raw.id].retryFiles?.length} 个素材
              </Button>
            ) : null}
          </div>
        ))}
      </div>

      <div className="space-y-2 border-t border-line pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={mode === "balanced" ? "default" : "outline"}
              onClick={() => { setMode("balanced"); setPageStart(0n); }}
            >
              均衡轮换
            </Button>
            <Button
              type="button"
              size="sm"
              variant={mode === "all" ? "default" : "outline"}
              onClick={() => { setMode("all"); setPageStart(0n); }}
            >
              去重全组合
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={pickRandomPlan} disabled={!planner || planner.total === 0n}>
              <Shuffle className="size-3.5" />
              随机低重合方案
            </Button>
          </div>
          <span className="text-fg-muted">
            {planner ? `可生成 ${planner.total.toString()} 套方案 · 已选 ${selectedPlans.length} 套` : planState.error}
          </span>
        </div>

        {visibleRows.length > 0 ? (
          <div className="space-y-1.5">
            {visibleRows.map(({ index, items }) => {
              const checked = selectedPlans.some((item) => samePlan(item, items, assetKey));
              return (
                <label
                  key={index.toString()}
                  className="flex cursor-pointer flex-wrap items-center gap-2 rounded-md border border-line bg-canvas px-3 py-2 text-xs"
                >
                  <input type="checkbox" checked={checked} onChange={() => togglePlan(items)} />
                  <span className="font-mono text-fg-muted">方案 #{(index + 1n).toString()}</span>
                  <span className="text-fg">{items.map((item, i) => `镜${i + 1}:${item.label}`).join(" → ")}</span>
                </label>
              );
            })}
            {planner && planner.total > PAGE_SIZE ? (
              <div className="flex items-center justify-end gap-2 text-xs">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={effectiveStart === 0n}
                  onClick={() => setPageStart(effectiveStart >= PAGE_SIZE ? effectiveStart - PAGE_SIZE : 0n)}
                >
                  上一页
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={effectiveStart + PAGE_SIZE >= planner.total}
                  onClick={() => setPageStart(effectiveStart + PAGE_SIZE)}
                >
                  下一页
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
