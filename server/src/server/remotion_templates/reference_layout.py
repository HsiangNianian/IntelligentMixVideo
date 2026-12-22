"""Measure flat title graphics for the Executor. Geometry is advisory, never an acceptance gate."""

from pathlib import Path
from typing import NamedTuple

from PIL import Image


class Corner(NamedTuple):
    """One isolated colour patch that crosses a corner of the face, anchored to the closest two edges."""

    side: str
    reach: int
    gap: int
    svg: str


class Panel(NamedTuple):
    """A flat face and its visible layers, in CSS pixels at the requested scale."""

    color: str
    width: int
    height: int
    ink: str
    text_width: int
    text_height: int
    rows: int
    backing: str
    edges: tuple[int, int, int, int]
    border: str
    inset: str
    accents: tuple[Corner, ...]

    def guide(self) -> str:
        """Give the model directly usable sizes, including visible backing on each independent edge."""
        left, top, right, bottom = self.edges
        layers = (f"Backing extends by {self.edges} (left, top, right, bottom). ") if self.backing else ""
        back = (f'<div style={{{{position:"absolute", left:{-left}, right:{-right}, top:{-top}, bottom:{-bottom}, '
                f'background:"{self.backing}"{self.border}}}}} />') if self.backing else ""
        size = (f"For one CJK line start with effect.json text.font_size={self.font_size}. "
                f"Leave at least {self.text_width + 24}px for the line so the sample stays on one row. ") if self.rows == 1 else ""
        return ("Measured flat design. Use these CSS px directly at 1080 canvas width, without another scale. "
                f"Face width {self.width}, minHeight {self.height}. Ink {self.ink} {self.text_width}x{self.text_height}, "
                f"about {self.rows} row(s). {size}{layers}If this is the requested design, start with this measured JSX "
                "inside the TextRoot line callback. Keep layer order and offsets, bind colours to props. "
                "Keep the measured SVG anchors and orientations. Complete each drawing inside its viewBox. "
                "Use shared endpoints for connected parts. Round curved edges with Q or C, keeping pointed tips.\n"
                f'<div style={{{{position:"relative",width:{self.width},margin:"0 auto"}}}}>\n{back}\n'
                f'<div style={{{{position:"relative",boxSizing:"border-box",minHeight:{self.height},background:"{self.color}",'
                f'display:"flex",alignItems:"center"{self.border}}}}}>\n{self.inset}\n'
                f'<div style={{{{width:"100%",boxSizing:"border-box",padding:"0 {(self.width - self.text_width) // 4}px",'
                'color:props.color,fontSynthesisWeight:"none"}}><LineText content={content} line={line}/></div>\n'
                '</div>\n' + "\n".join(c.svg for c in self.accents) + '\n</div>')

    @property
    def font_size(self) -> int:
        """Estimate one CJK em from its ink height, within the IMV fontSize range."""
        return max(24, min(240, round(self.text_height * 1.1)))

    def compare(self, actual: "Panel") -> str:
        """Report large deviations at equal face width, ignoring crop margins and overall zoom."""
        scale = self.width / actual.width
        changes = []
        if self.rows == 1 and actual.rows > 1:
            changes.append(f"{actual.rows} rows vs 1, check wrapping and try text.font_size={self.font_size}")
        for name, expected, seen in (("face height", self.height, actual.height), ("ink width", self.text_width, actual.text_width)):
            if abs(expected - seen * scale) > expected * 0.15:
                changes.append(f"{name} {round(seen * scale)} vs {expected}")
        if self.backing:
            for name, expected, seen in zip(("left", "top", "right", "bottom"), self.edges, actual.edges):
                if abs(expected - seen * scale) > max(6, expected * 0.35):
                    changes.append(f"{name} backing {round(seen * scale)} vs {expected}")
        for expected in self.accents:
            match = next((c for c in actual.accents if c.side == expected.side), None)
            if not match:
                changes.append(f"{expected.side} fill not detected, check its size and outline against the measured SVG")
            elif expected.gap <= 2 and match.gap * scale >= 6:
                changes.append(f"{expected.side} appears detached by {round(match.gap * scale)}px, "
                               "move the floating part towards the face to connect it")
            elif expected.reach and abs(match.reach * scale - expected.reach) > max(16, expected.reach * 0.4):
                changes.append(f"{expected.side} protrusion {round(match.reach * scale)} vs {expected.reach}")
        return (". At equal face width, rendered vs reference (px): " + ", ".join(changes) +
                ". Check these specific differences before reporting; ignore intentional changes.") if changes else ""


def _find_face(rgb, alpha):
    """Pick a wide solid component with room above and below it, keeping the masks for layer measurements."""
    import cv2
    import numpy as np

    height, width = alpha.shape
    bins = (rgb // 16).astype(np.int32) @ [256, 16, 1]
    counts = np.bincount(bins.ravel())
    # Cluster neighbouring shades of a fill without assuming any particular foreground or backdrop colour.
    palette = []
    face = None
    for key in counts.argsort()[::-1][:12]:
        if counts[key] < width * height * 0.002:
            break
        color = np.median(rgb[bins == key], axis=0).astype(np.int32)
        if any(np.max(abs(color - old)) < 36 for old, _, _ in palette):
            continue
        mask = cv2.inRange(rgb, color - 26, color + 26)
        mask[alpha < 128] = 0
        name = "#%02X%02X%02X" % tuple(color)
        palette.append((color, name, mask))
        _, _, stats, _ = cv2.connectedComponentsWithStats(mask)
        if len(stats) <= 1:
            continue
        x, y, w, h, area = map(int, stats[1 + stats[1:, 4].argmax()])
        if (0 < y and y + h < height and w >= width * 0.4 and h >= 18 and w > 1.5 * h and area >= w * h * 0.48
                and (face is None or area > face[-1])):
            face = (name, color, x, y, w, h, area)
    return face, palette


def _borders(rgb, base, x, y, w, h, scale):
    """Suggest CSS only for a visible outline or repeated gaps along the inner top edge."""
    import numpy as np

    # Search across the middle of the top edge for a thin outline and a regularly broken inner rule.
    band = rgb[:, x + w // 4:x + 3 * w // 4]
    contrast = np.abs(band.astype(np.int32) - base).max(axis=2)
    border = inset = stroke = ""
    if y >= 3:
        outer_colors = np.median(band[y - 3:y], axis=1).astype(int)
        if np.max(abs(outer_colors[0] - outer_colors[1])) > 30:
            stroke = "#%02X%02X%02X" % tuple(outer_colors[1])
            border = f',border:"{max(1, round(1.5 * scale))}px solid {stroke}"'
    stripes = contrast[y + 1:y + h // 6] > 35
    for index in np.argsort(contrast[y + 1:y + h // 6].mean(axis=1))[::-1]:
        painted = stripes[index]
        if 0.2 < painted.mean() < 0.85 and np.count_nonzero(np.diff(painted)) >= 8:
            dash = "#%02X%02X%02X" % tuple(np.median(band[y + 1 + index][painted], axis=0).astype(int))
            offset = round((index + 1) * scale)
            inset = f'<div style={{{{position:"absolute",inset:{offset},border:"{max(1, round(1.4 * scale))}px dashed {dash}"}}}}/>'
            break
    return border, inset, stroke


def _corners(mask, color, foreground, box, scale, stroke):
    """Trace bounded corner fills only. Reserve space for details protruding past the fill, e.g. a hinged top."""
    import cv2
    import numpy as np

    x, y, w, h = box
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for contour in contours:
        a, b, cw, ch = cv2.boundingRect(contour)
        if not (w * 0.045 < cw < w * 0.3 and h * 0.2 < ch < h and cv2.contourArea(contour) > cw * ch * 0.28):
            continue
        if b + ch <= y or b >= y + h or not (a < x < a + cw or a < x + w < a + cw):
            continue
        if b >= y + h / 3 and b + ch <= y + 2 * h / 3:
            continue
        points = cv2.approxPolyDP(contour, max(1, cv2.arcLength(contour, True) * 0.01), True)
        if not 3 <= len(points) <= 24:
            continue
        upper = b < y + h / 3
        band = foreground[:y, a:a + cw] if upper else foreground[y + h:, a:a + cw][::-1]
        painted = np.flatnonzero((band > 0).mean(axis=1) > 0.08)
        reach = max(0, y - b if upper else b + ch - y - h)
        gap = 0
        if len(painted) and 0 < painted[0] and len(band) - painted[0] < h:
            reach = max(reach, len(band) - int(painted[0]))
            # A band of empty rows between coloured pieces indicates a possible disconnected joint.
            gap = int(np.diff(painted).max(initial=1)) - 1
        top = min(b, y - reach) if upper else b
        bottom = b + ch if upper else max(b + ch, y + h + reach)
        side = ("top" if upper else "bottom") + ("-left" if a < x else "-right")
        horizontal = f"left:{round((a - x) * scale)}" if a < x else f"right:{round((x + w - a - cw) * scale)}"
        vertical = f"top:{round((top - y) * scale)}" if upper else f"bottom:{round((y + h - bottom) * scale)}"
        path = "M" + " ".join(f"{px - a},{py - top}" for px, py in points[:, 0]) + "Z"
        svg = (f"<svg viewBox='0 0 {cw} {bottom - top}' width='{round(cw * scale)}' height='{round((bottom - top) * scale)}' "
               f'style={{{{position:"absolute",{horizontal},{vertical},overflow:"visible"}}}}>'
               f'<path d="{path}" fill="{color}"{stroke}/></svg>')
        yield cw * ch, Corner(side, round(reach * scale), round(gap * scale), svg)


def read_panel(path: Path) -> Panel | None:
    """Open, measure and close the reference within the same worker thread."""
    with Image.open(path) as image:
        return measure_panel(image)


def measure_panel(image: Image.Image) -> Panel | None:
    """Estimate high-contrast text on a solid rectangular face. Ignore scenes and uncertain layouts."""
    import cv2
    import numpy as np

    # Bound CPU and memory even for large screenshots. Ignore transparent RGB and the surrounding scene.
    image = image.convert("RGBA")
    image.thumbnail((640, 640))
    width, height = image.size
    if min(width, height) < 32:
        return None
    rgba = np.asarray(image)
    rgb = rgba[:, :, :3].copy()
    rgb[rgba[:, :, 3] < 128] = 128
    face, palette = _find_face(rgb, rgba[:, :, 3])
    if face is None:
        return None
    fill, base, x, y, w, h, _ = face
    scale = 1080 / width
    border, inset, outline = _borders(rgb, base, x, y, w, h, scale)
    stroke = f' stroke="{outline}" strokeWidth="1.5" strokeLinejoin="round"' if outline else ""
    # A central contrasting cluster estimates the ink, excluding inset strokes and ornaments at the edges.
    ink = []
    backing = []
    accents = []
    # Estimate protrusions against the outer canvas, separate from the coloured part of each icon.
    outer = np.concatenate((rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]))
    scene = np.median(outer, axis=0).astype(np.int32)
    foreground = cv2.bitwise_not(cv2.inRange(rgb, scene - 26, scene + 26))
    for color, name, mask in palette:
        if name == fill:
            continue
        interior = mask[y + h // 6:y + h - h // 6, x + w // 12:x + w - w // 12]
        _, _, iw, ih = cv2.boundingRect(interior)
        if np.max(abs(base - color)) > 80 and iw > w / 5 and ih > h / 12 and cv2.countNonZero(interior) > w * h * 0.01:
            active = np.count_nonzero(interior, axis=1) > w * 0.015
            row_count = np.count_nonzero(np.diff(np.r_[0, active, 0]) == 1)
            if 1 <= row_count <= 4:
                ink.append((cv2.countNonZero(interior), name, iw, ih, int(row_count)))
        # Sample central strips so a corner illustration cannot inflate the size of the backing.
        rows = mask[y + h // 3:y + h - h // 3].mean(axis=0) > 127
        cols = mask[:, x + w // 3:x + w - w // 3].mean(axis=1) > 127
        edges = []
        thickness = 0
        for strip in (rows[:x][::-1], cols[:y][::-1], rows[x + w:], cols[y + h:]):
            visible = np.flatnonzero(strip)
            if len(visible) and visible[0] < h * 0.15 and visible[-1] < len(strip) - 1:
                edges.append(int(visible[-1]) + 1)
                thickness += len(visible)
            else:
                edges.append(0)
        if max(edges) >= max(3, h * 0.05) and sum(edges) < w / 2:
            backing.append((thickness, name, tuple(round(v * scale) for v in edges)))
        if np.ptp(color) >= 45:
            accents.extend(_corners(mask, name, foreground, (x, y, w, h), scale, stroke))
    if not ink:
        return None
    _, text, iw, ih, row_count = max(ink)
    _, back, sides = max(backing, default=(0, "", (0, 0, 0, 0)))
    # Keep one dominant silhouette per corner instead of describing its outline as another decoration.
    corners = {}
    for _, corner in sorted(accents, reverse=True):
        corners.setdefault(corner.side, corner)
    return Panel(fill, round(w * scale), round(h * scale), text, round(iw * scale), round(ih * scale), row_count,
                 back, sides, border, inset, tuple(corners.values()))
