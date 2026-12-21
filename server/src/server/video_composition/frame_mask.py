"""把模板上下背景栏生成透明 PNG 并转存 ZOS；在线程池调用，不改变源视频与文字。"""

from math import floor
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image, ImageDraw, ImageOps

from .settings import ZosSettings
from .zos import upload_public
from ..template.images import read_image


def upload_mask(mask: dict, width: int, height: int, task_id: str, settings: ZosSettings,
                timeout: float, prefix: str, *, diagnostics: dict | None = None) -> str | None:
    """使用已校验的模板快照，按成片像素四舍五入；关闭或零高度时不生成与上传。"""
    rects = []
    bars = {}
    for edge in ("top", "bottom"):
        bar = mask[edge]
        size = floor(height * bar["height"] / 100 + 0.5) if bar["enabled"] else 0
        bars[edge] = {"height_px": size, "fill": "disabled" if not size else "image" if bar.get("imageId")
                      else "gradient" if (bar.get("gradient") or {}).get("enabled") else "color"}
        if size:
            rects.append((0 if edge == "top" else height - size, size, bar))
    if diagnostics is not None:
        diagnostics.update(width=width, height=height, bars=bars)
    if not rects:
        return None
    with TemporaryDirectory() as directory:
        path = Path(directory) / "frame-mask.png"
        with Image.new("RGBA", (width, height)) as image:
            draw = ImageDraw.Draw(image)
            for y, size, bar in rects:
                if image_id := bar.get("imageId"):
                    with Image.open(BytesIO(read_image(image_id))) as source:
                        # 调整栏高或成片比例后仍等比显示。旧快照没有 imageFit，沿用原布局。
                        if bar.get("imageFit") == "cover":
                            fill = ImageOps.fit(source, (width, size), Image.Resampling.LANCZOS)
                        elif bar.get("imageFit") == "contain":
                            scale = min(width / source.width, size / source.height)
                            dims = tuple(max(1, floor(side * scale + 0.5)) for side in source.size)
                            fill = source.resize(dims, Image.Resampling.LANCZOS)
                        else:
                            fill = source.resize((width, size), Image.Resampling.LANCZOS)
                        image.alpha_composite(fill, ((width - fill.width) // 2, y + (size - fill.height) // 2))
                    continue
                gradient = bar.get("gradient")
                if not gradient or not gradient["enabled"]:
                    draw.rectangle((0, y, width - 1, y + size - 1), fill=bar["color"])
                    continue
                start = [int(bar["color"][i:i + 2], 16) for i in (1, 3, 5)]
                end = [int(gradient["endColor"][i:i + 2], 16) for i in (1, 3, 5)]
                # 与 Canvas 共用 sRGB 插值与向上取半规则，单像素栏显示起始色。
                for row in range(size):
                    distance = row if gradient["direction"] == "down" else size - 1 - row
                    t = min(1, distance / (max(1, size - 1) * gradient["range"] / 100))
                    color = tuple(floor(a + (b - a) * t + 0.5) for a, b in zip(start, end))
                    draw.line((0, y + row, width - 1, y + row), fill=(*color, 255))
            image.save(path)
        return upload_public([(path, f"{prefix}/{task_id}-mask.png", "image/png")], settings, timeout)[0]
