"""素材、圆形蒙版与同屏的实际画面区间，供时间线、转场、Remotion 和抠像检查共用。"""

from collections.abc import Iterable
from math import floor

from ..template.split_screen import SplitScreen


def material_intervals(matches: list[dict], duration: float) -> dict[int, tuple[float, float]]:
    """返回 {segment_id: (start, end)}，只含有画面区间的命中片段，按片段顺序排列。

    素材服务给出 `matched_candidate_start_time/end_time` 时，素材按该区间播放并覆盖其后未命中片段的数字人画面；
    缺少这两个字段的旧回执沿用字幕区间。区间依次裁去与前一素材的重叠并限制在成片总长内，裁空的片段不出画面。
    """
    intervals, cursor = {}, 0.0
    for item in matches:
        if not item.get("matched_candidate_url"):
            continue
        start, end = item.get("matched_candidate_start_time"), item.get("matched_candidate_end_time")
        if start is None or end is None:
            start, end = item["start_time"], item["end_time"]
        start, end = max(start, cursor), min(end, duration)
        if end > start:
            intervals[item["segment_id"]] = (start, end)
            cursor = end
    return intervals


def mask_bounds(opening: dict | None, *, duration: float, fps: int) -> tuple[float, float]:
    """从快照还原帧边界，消除时长相减再相加的误差，保留裁到实际片尾的不足一帧。"""
    if not opening or not opening["duration"]:
        return 0, 0
    start = opening.get("start", 0)
    end = start + opening["duration"]
    return start, duration if abs(end - duration) < 1e-8 else round(end * fps) / fps


def overlay_out(end: float, duration: float) -> float:
    """IMS 出点包含该时刻，中间切点退一个最小单位，片尾保持完整。"""
    return round(end - 0.0001, 4) if end < duration else end


def visible_split_intervals(intervals: Iterable[tuple[float, float]], opening: dict | None, *,
                            duration: float, fps: int, layout: SplitScreen | None = None) -> list[tuple[float, float]]:
    """按帧限制头像时段，与素材取交集后扣除黑底蒙版，合并相邻同屏片段。"""
    first, last = 0.0, duration
    if layout and layout.layout == "circle" and (circle := layout.circle_avatar):
        if circle.start >= duration:
            return []
        frame = floor(circle.start * fps + 0.5)
        first = frame / fps
        if circle.duration is not None and circle.duration < duration:
            last = min(duration, (frame + max(1, floor(circle.duration * fps + 0.5))) / fps)
    left, right = mask_bounds(opening, duration=duration, fps=fps)
    visible = []
    for start, end in intervals:
        start, end = max(start, first), min(end, last)
        for a, b in ((start, min(end, left)), (max(start, right), end)):
            if a >= b:
                continue
            if visible and visible[-1][1] == a:
                visible[-1] = (visible[-1][0], b)
            else:
                visible.append((a, b))
    # 先合并相邻素材，再剔除 IMS 出点修正后没有正时长的碎片，避免截短连续显示的人像。
    return [(a, b) for a, b in visible if a < overlay_out(b, duration)]
