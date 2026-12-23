/** 云端 AI 资产目录状态：工作区可见时按需读取，返回模板页、服务端推送与代理无心跳时的窗口聚焦补读；切换页签复用已读结果，减少重复全量拉取。 */
import { useCallback, useEffect, useRef, useState } from "react";
import { listSprites, watchCatalog } from "@/features/sprites/api";
import type { SpriteAsset } from "@/features/sprites/model";

/** SSE 近期收到心跳（服务端每 15 秒一次）时认为推送链路健康，窗口重新聚焦无需再次全量拉取目录。 */
const HEALTHY_SSE_MS = 25_000;

/** 目录只在需要且工作区可见时读取；主导航保留挂载，返回时补读以恢复漏掉推送的变化，隐藏期间保留已有目录和订阅。 */
export function useSpriteCatalog(hasClips: boolean, active = true) {
  const [assets, setAssets] = useState<SpriteAsset[] | null>(null);
  const [error, setError] = useState("");
  // wanted 表示资产区已展开，read 表示右栏只借这份目录列出字效（读完不订阅推送，也不随推送重读）。
  const [wanted, setWanted] = useState(false);
  const [read, setRead] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const loaded = useRef(false);
  const inFlight = useRef(false);
  const lastPingAt = useRef(0);
  const needed = wanted || read || hasClips;

  useEffect(() => {
    if (!needed || !active) return;
    const controller = new AbortController();
    inFlight.current = true;
    setError("");
    listSprites(controller.signal).then((items) => {
      if (controller.signal.aborted) return;
      loaded.current = true;
      inFlight.current = false;
      setAssets(items);
    }, (reason) => {
      if (controller.signal.aborted) return;
      inFlight.current = false;
      setError(reason instanceof Error ? reason.message : "AI 资产读取失败");
    });
    return () => {
      controller.abort();
      inFlight.current = false;
    };
  }, [attempt, needed, active]);

  // 资产库共享，任何人都能保存、改名或删除：目录在用时订阅服务端推送，每次变化重新读取。
  // 代理挡住推送（未收到心跳）时，切回窗口也会重新读取；推送链路健康时跳过冗余聚焦拉取。
  const watching = wanted || hasClips;
  useEffect(() => {
    if (!watching) return;
    let firstPush = true;
    const onChanged = () => {
      // 服务端在 SSE 刚建连时会立刻推一次 `catalog.changed`；若此时目录请求已在途则合并，避免背靠背重复拉取。
      if (firstPush && inFlight.current) {
        firstPush = false;
        return;
      }
      firstPush = false;
      setAttempt((value) => value + 1);
    };
    const onFocus = () => {
      if (lastPingAt.current && Date.now() - lastPingAt.current < HEALTHY_SSE_MS) return;
      setAttempt((value) => value + 1);
    };
    const stop = watchCatalog(onChanged, () => { lastPingAt.current = Date.now(); });
    window.addEventListener("focus", onFocus);
    return () => {
      stop();
      window.removeEventListener("focus", onFocus);
    };
  }, [watching]);

  /** 切到 AI 资产页签时按需开启目录与推送；已读成且无错误时直接复用，不重复全量拉取。 */
  const open = useCallback(() => {
    setWanted(true);
    if (!loaded.current) setAttempt((value) => value + 1);
  }, []);

  /** 手动刷新或变更后强制重新读取目录。 */
  const refresh = useCallback(() => { setWanted(true); setAttempt((value) => value + 1); }, []);

  /** 右栏选中标题或字幕时读一次目录（「用 Remotion 字效显示」需要它），不订阅推送。 */
  const peek = useCallback(() => setRead(true), []);

  return { assets, error, open, refresh, peek };
}
