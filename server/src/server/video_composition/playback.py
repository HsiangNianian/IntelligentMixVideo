"""命中素材的实际画面区间；时间线、转场、Remotion 同屏与抠像检查共用，避免各处按字幕时间各算一套。"""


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
