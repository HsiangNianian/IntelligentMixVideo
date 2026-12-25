"""同屏渲染准备：只探测用到的媒体尺寸，生成并上传底色与边框，纯几何仍由模板配置解释。"""

import asyncio
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image, ImageDraw
import httpx
from botocore.exceptions import BotoCoreError, ClientError

from ..template.split_screen import ScreenWindow, SplitScreen, screen_rect
from ..template.avatar import AvatarEffects
from .errors import CompositionError
from .media import ffprobe_json
from .playback import material_intervals, visible_split_intervals
from .settings import ZosSettings
from .zos import upload_public, object_prefix


def circle_rect(window: ScreenWindow, width: int, height: int) -> dict:
    """头像与描边共用窗口内居中的正方形，忽略分区的显示方式与圆角。"""
    return screen_rect(window.model_copy(update={"fit": "Contain"}), [1, 1], width, height)


def border_image(rect: dict, color: str) -> Image.Image:
    """透明底内描边；两倍采样后缩小，避免圆角边缘出现锯齿。"""
    w, h = rect["width"], rect["height"]
    image = Image.new("RGBA", (w * 2, h * 2))
    draw = ImageDraw.Draw(image)
    r, b = rect["radius"] * 2, rect["border"] * 2
    draw.rounded_rectangle((0, 0, w * 2 - 1, h * 2 - 1), radius=r, fill=color)
    # Pillow 包含矩形右下端点，分数描边接近半径时内框可能已无可清空的像素。
    if 2 * b <= min(w, h) * 2 - 1:
        draw.rounded_rectangle((b, b, w * 2 - 1 - b, h * 2 - 1 - b), radius=max(0, r - b), fill=(0, 0, 0, 0))
    return image.resize((w, h), Image.Resampling.LANCZOS)


async def prepare(task_id: str, data: dict, timeout: float) -> dict | None:
    """准备一次任务真正命中的媒体；结果随任务保存，恢复时不重传装饰图片。"""
    layout = SplitScreen.model_validate(data["template"].get("split_screen") or {})
    if not layout.enabled or (layout.layout == "circle" and not data.get("avatar_opening")):
        return None
    # 只准备成片里真正出现的素材；区间被裁空的素材不探测，读取失败也不拖垮任务。
    duration = data["duration_ms"] / 1000
    visible = material_intervals(data.get("matches", []), duration)
    if layout.layout == "circle" and not visible_split_intervals(visible.values(), data["avatar_opening"], layout=layout,
                                                                 duration=duration, fps=data["output"]["fps"]):
        return None
    urls = list(dict.fromkeys(item["matched_candidate_url"] for item in data.get("matches", []) if item["segment_id"] in visible))
    if not urls:
        return None
    avatar = data["request"]["videoUrl"]
    sizes = {}
    try:
        for url in dict.fromkeys([avatar, *urls]):
            if layout.layout != "split" and url != avatar:
                continue
            info = await ffprobe_json(url, timeout, "-select_streams", "v:0", "-show_entries", "stream=width,height,sample_aspect_ratio:stream_side_data=rotation")
            stream = info["streams"][0]
            w, h = int(stream["width"]), int(stream["height"])
            if w <= 0 or h <= 0:
                raise ValueError("媒体尺寸无效")
            sar = stream.get("sample_aspect_ratio", "1:1")
            if sar not in ("N/A", "0:1"):
                a, b = map(int, sar.split(":"))
                w *= a / b
            rotation = next((item["rotation"] for item in stream.get("side_data_list", []) if "rotation" in item), 0)
            sizes[url] = [h, w] if abs(rotation) % 180 == 90 else [w, h]
        return await asyncio.to_thread(_images, task_id, data, layout, urls, avatar, sizes, timeout)
    except (OSError, ValueError, KeyError, IndexError, TypeError, TimeoutError, httpx.HTTPError, BotoCoreError, ClientError) as exc:
        raise CompositionError("split_screen_prepare_failed", "无法读取同屏素材尺寸或准备布局图片", "assembling") from exc


def _images(task_id: str, data: dict, layout: SplitScreen, urls: list[str], avatar: str, sizes: dict, timeout: float) -> dict:
    """CPU 绘图和对象存储都在工作线程；图片只包含几何、颜色，不复制用户视频。"""
    width, height = (data["output"][key] for key in ("width", "height"))
    result = {"media": sizes, "material_borders": {}}
    if layout.layout == "circle" and (circle := layout.circle_avatar) and circle.border_width:
        rect = circle_rect(layout.avatar, width, height)
        radius = rect["width"] / 2
        rect.update(radius=radius, border=min(radius, circle.border_width * min(width / 1080, height / 1920)))
        with TemporaryDirectory() as directory:
            path = Path(directory) / "avatar-ring.png"
            border_image(rect, circle.border_color).save(path)
            key = f"{object_prefix(data)}/{task_id}/split-screen/{path.name}"
            result["avatar_border"] = upload_public([(path, key, "image/png")], ZosSettings(), timeout)[0]
        return result
    if layout.layout != "split":
        return result
    prefix = f"{object_prefix(data)}/{task_id}/split-screen"
    with TemporaryDirectory() as directory:
        root = Path(directory)
        Image.new("RGB", (width, height), layout.background_color).save(root / "background.png")
        files = [(root / "background.png", f"{prefix}/background.png", "image/png")]
        borders = []
        cutout = AvatarEffects.model_validate(data["template"].get("avatar_effects") or {}).remove_background
        for role, window, sources in (("material", layout.material, urls), ("avatar", layout.avatar, [avatar])):
            if not window.border_width or (role == "avatar" and cutout):
                continue
            for url in sources:
                rect = screen_rect(window, sizes[url], width, height)
                path = root / f"border-{len(borders)}.png"
                border_image(rect, window.border_color).save(path)
                borders.append((role, url))
                files.append((path, f"{prefix}/{path.name}", "image/png"))
        uploaded = upload_public(files, ZosSettings(), timeout)
        result["background"] = uploaded[0]
        for (role, source), url in zip(borders, uploaded[1:]):
            if role == "avatar":
                result["avatar_border"] = url
            else:
                result["material_borders"][source] = url
    return result


def window_clip(clip: dict, window, source: list[float], width: int, height: int, *, remove_background: bool = False,
                circle: dict | None = None, feather: float = 0.02) -> dict:
    """窗口保留静音；圆形头像先截头部再等比放入窗口，普通窗口可选择抠像或圆角。"""
    rect = circle_rect(window, width, height) if circle else screen_rect(window, source, width, height)
    effects = [effect for effect in clip.get("Effects", []) if effect["Type"] != "Background"]
    if circle:
        r = circle["radius"]
        effects.extend([
            # Crop 的比例值上限为 0.9999；1 不属于其比例/像素有效区间。
            {"Type": "Crop", "X": max(0, circle["x"] - r), "Y": max(0, circle["y"] - r * circle["aspect"]),
             "Width": min(0.9999, r * 2), "Height": min(0.9999, r * 2 * circle["aspect"])},
            {"Type": "VFX", "SubType": "mask_circle", "ExtParams":
             f"x=0.5,y=0.5,width=1.0,height=1.0,antialias={feather:.6f}"},
        ])
    elif remove_background:
        effects.append({"Type": "AI_RealMatting"})
    elif rect["radius"]:
        radius = rect["radius"] if rect["radius"] > 1 else rect["radius"] / max(rect["width"], rect["height"])
        effects.append({"Type": "VFX", "SubType": "mask_rec", "ExtParams":
                        f'x=0.5,y=0.5,width=1.0,height=1.0,radius={radius:.6f},antialias={0.5 / max(rect["width"], rect["height"]):.8f}'})
    return {**clip, "X": rect["x"], "Y": rect["y"], "Width": rect["width"], "Height": rect["height"],
            "AdaptMode": "Cover", "Effects": effects}


def border_clip(clip: dict, url: str) -> dict:
    """边框和所属窗口使用相同位置及显示区间，透明角露出真正的下层。"""
    return {key: value for key, value in clip.items() if key in ("X", "Y", "Width", "Height", "TimelineIn", "TimelineOut")} | {
        "Type": "Image", "MediaURL": url, "Duration": clip["TimelineOut"] - clip["TimelineIn"], "AdaptMode": "Fill",
    }
