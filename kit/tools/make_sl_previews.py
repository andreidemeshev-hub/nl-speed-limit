#!/usr/bin/env python3
"""Generate BMW iDrive 7 split-pane preview illustrations for Speed Limit.

Matches Maps on cluster's visual language (robertnisipeanu/idrive-apps):
957 x 639 RGBA quantized PNGs, art in the top 957 x 419 (the ID7 HMI overlays
the description text on the bottom 220 px), supersampled 3x with subtle BMW red
ambient glow. Requires Pillow (with libimagequant when available).

    python kit/tools/make_sl_previews.py
"""
from math import cos, radians, sin
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

OUT = Path(__file__).resolve().parents[2] / 'apps' / 'speed_limit' / 'images'
# The ID7 HMI overlays the description on the bottom 220 px of a 957 x 639 pane.
W, H, S = 957, 419, 3
WHITE, RED, DIM = '#eff3f6', '#ff533a', '#a7afb9'
PANEL, ROAD, INK = '#14151a', '#555660', '#111318'

draw = None


def box(x, y, w, h):
    return tuple(round(i * S) for i in (x, y, x + w, y + h))


def rect(x, y, w, h, r=12, colour=WHITE, fill=PANEL, width=5):
    draw.rounded_rectangle(box(x, y, w, h), round(r * S), fill, colour, round(width * S))


def line(*xy, colour=WHITE, width=6):
    draw.line([round(v * S) for v in xy], colour, round(width * S), joint='curve')


def circle(x, y, r, colour=WHITE, fill=None, width=5):
    draw.ellipse(box(x - r, y - r, 2 * r, 2 * r), fill, colour, round(width * S))


def arrow(x, y, dx, dy, colour=RED, width=9):
    line(x, y, x + dx, y + dy, colour=colour, width=width)
    # unit-scaled arrowhead so short and long arrows look equally crisp
    mag = max(1.0, (dx * dx + dy * dy) ** 0.5)
    ux, uy = dx / mag, dy / mag
    hl, hw = min(28, mag * 0.32), min(20, mag * 0.24)
    bx, by = x + dx - ux * hl, y + dy - uy * hl
    line(bx - uy * hw, by + ux * hw, x + dx, y + dy, bx + uy * hw, by - ux * hw, colour=colour, width=width)


def digit6(cx, cy, h, colour, sw):
    """Crisp geometric '6' centred at (cx, cy), height h."""
    w = h * 0.58
    x0, y0 = cx - w / 2, cy - h / 2
    r = w / 2
    # bottom loop
    draw.ellipse(box(x0, cy - h * 0.04, w, h * 0.54), None, colour, round(sw * S))
    # left stem curving up and over top
    draw.arc(box(x0, y0, w, h * 0.62), 180, 340, colour, round(sw * S))
    line(x0 + sw * 0.5, y0 + h * 0.28, x0 + sw * 0.5, cy + h * 0.22, colour=colour, width=sw)


def digit0(cx, cy, h, colour, sw):
    """Crisp geometric '0' centred at (cx, cy), height h."""
    w = h * 0.58
    draw.rounded_rectangle(box(cx - w / 2, cy - h / 2, w, h), round(w * 0.48 * S), None, colour, round(sw * S))


def sign(cx, cy, r, mode='normal'):
    """European speed-limit sign centred at (cx, cy), radius r.
    mode: 'normal' | 'over' | 'dashes' | 'dim' | 'mini'
    """
    ring = max(4.0, r * 0.16)
    if mode == 'over':
        circle(cx, cy, r, WHITE, RED, max(3.5, r * 0.08))
        sw = max(3.5, r * 0.11)
        dh = r * 0.78
        digit6(cx - r * 0.27, cy, dh, WHITE, sw)
        digit0(cx + r * 0.27, cy, dh, WHITE, sw)
    elif mode == 'dashes':
        circle(cx, cy, r, DIM, WHITE, ring)
        dw, dh, gap = r * 0.30, max(4.0, r * 0.13), r * 0.10
        x0 = cx - (3 * dw + 2 * gap) / 2
        for i in range(3):
            draw.rounded_rectangle(box(x0 + i * (dw + gap), cy - dh / 2, dw, dh), round(dh * 0.25 * S), INK)
    elif mode == 'dim':
        circle(cx, cy, r, DIM, PANEL, max(4.0, r * 0.13))
    elif mode == 'mini':
        circle(cx, cy, r, RED, WHITE, max(3.5, r * 0.22))
        sw = max(2.5, r * 0.12)
        dh = r * 0.72
        digit6(cx - r * 0.25, cy, dh, INK, sw)
        digit0(cx + r * 0.25, cy, dh, INK, sw)
    else:
        circle(cx, cy, r, RED, WHITE, ring)
        sw = max(3.5, r * 0.11)
        dh = r * 0.78
        digit6(cx - r * 0.27, cy, dh, INK, sw)
        digit0(cx + r * 0.27, cy, dh, INK, sw)


def camera_glyph(cx, cy, s, colour=WHITE, fill=PANEL, width=5):
    """Speed camera icon (body, flash bump, concentric lens)."""
    w, h = s, s * 0.64
    x, y = cx - w / 2, cy - h / 2 + s * 0.06
    rect(x + w * 0.14, y - s * 0.16, w * 0.32, s * 0.18, 5, colour, fill, width)
    rect(x, y, w, h, 10, colour, fill, width)
    circle(cx, y + h / 2, h * 0.31, colour, fill, width)
    circle(cx, y + h / 2, h * 0.12, colour, colour, max(2, width - 2))


def map_pane(x, y, width, height, with_sign=False):
    left, top = x - width // 2, y - height // 2
    rect(left, top, width, height, 12, DIM, PANEL, 3)
    for k in (-1, 1):
        line(x + k * width * 0.26, top + 5, x + k * width * 0.15, top + height - 5, colour=ROAD, width=4)
        line(left + 5, y + k * height * 0.24, left + width - 5, y + k * height * 0.13, colour=ROAD, width=4)
    line(x, y + height * 0.44, x, y - height * 0.12, x + width * 0.25, y - height * 0.26, colour=DIM, width=5)
    if with_sign:
        sr = max(18, min(width, height) * 0.22)
        sign(left + width - sr - 14, top + sr + 14, sr, 'mini')


def cluster(y, width=568, enabled=True, with_sign=True):
    height = width * 0.39
    rect(478 - width / 2, y - height / 2, width, height, 40, WHITE, PANEL, 7)
    for sgn in (-1, 1):
        x, r = 478 + sgn * width * 0.328, width * 0.105
        draw.arc(box(x - r, y - r, 2 * r, 2 * r), 135, 405, DIM, round(5 * S))
        for a in range(135, 406, 27):
            dx, dy = r * cos(radians(a)), r * sin(radians(a))
            line(x + dx, y + dy, x + 0.82 * dx, y + 0.82 * dy, width=3)
        line(x, y, x + sgn * r * 0.4, y - r * 0.55, colour=RED)
        circle(x, y, 6, WHITE, WHITE)
    if enabled:
        map_pane(478, y, int(width * 0.35), int(height * 0.76), with_sign=with_sign)


def hud(y=210, w=494, h=236):
    a, b = w / 2, w * 0.36
    line(478 - a, y + h / 2, 478 - b, y - h / 2, 478 + b, y - h / 2, 478 + a, y + h / 2, 478 - a, y + h / 2, width=8)


def road_bg(cx=478, cy=255):
    """Subtle perspective road silhouette for 'This road' previews."""
    line(cx - 210, cy + 100, cx - 70, cy - 110, colour=DIM, width=7)
    line(cx + 210, cy + 100, cx + 70, cy - 110, colour=DIM, width=7)
    for y0, y1 in ((cy - 92, cy - 55), (cy - 25, cy + 25), (cy + 58, cy + 98)):
        line(cx, y0, cx, y1, colour=ROAD, width=6)


def draw_preview(name):
    if name == 'cluster':
        cluster(210, with_sign=True)
    elif name == 'both':
        hud(109, 330, 126)
        sign(478, 109, 42, 'mini')
        cluster(284, 450, with_sign=True)
    elif name == 'off':
        cluster(210, enabled=False)
        line(311, 358, 645, 62, colour=RED, width=12)
    elif name == 'hud':
        hud()
        sign(478, 210, 74, 'normal')
    elif name == 'over-off':
        sign(478, 210, 128, 'normal')
    elif name == 'over-red':
        sign(478, 210, 122, 'over')
        # upward speed chevrons on right
        for dy in (-32, 8):
            line(642, 224 + dy, 668, 198 + dy, 694, 224 + dy, colour=RED, width=9)
    elif name == 'nolimit-hide':
        sign(478, 210, 122, 'dim')
        line(338, 344, 618, 76, colour=RED, width=12)
    elif name == 'nolimit-dashes':
        sign(478, 210, 128, 'dashes')
    elif name == 'cam-on':
        # sign joined to white camera+distance pill (matching apps/speed_limit/sign.js)
        rect(386, 134, 326, 152, 76, WHITE, PANEL, 7)
        camera_glyph(538, 210, 74, WHITE, PANEL, 5)
        line(600, 198, 672, 198, colour=RED, width=9)
        line(600, 224, 650, 224, colour=DIM, width=6)
        sign(372, 210, 114, 'normal')
    elif name == 'cam-off':
        camera_glyph(478, 215, 220, DIM, PANEL, 8)
        line(334, 346, 622, 74, colour=RED, width=12)
    elif name == 'fix-map':
        road_bg(478, 235)
        sign(478, 190, 82, 'normal')
        # curved refresh arrow around the bottom-right back to map
        draw.arc(box(510, 206, 118, 118), -30, 210, RED, round(9 * S))
        line(602, 212, 620, 236, 590, 240, colour=RED, width=8)
    elif name == 'fix-set':
        road_bg(478, 235)
        sign(452, 195, 86, 'normal')
        # bold red edit pencil badge on the right
        circle(576, 250, 48, RED, PANEL, 6)
        line(554, 272, 596, 230, colour=WHITE, width=9)
        line(550, 276, 560, 274, colour=RED, width=7)
        line(588, 222, 604, 238, colour=RED, width=7)
    elif name == 'fix-undo':
        sign(478, 228, 92, 'normal')
        draw.arc(box(322, 78, 312, 230), 190, 355, RED, round(11 * S))
        line(302, 186, 326, 146, 360, 174, colour=RED, width=11)
    elif name == 'fix-clear':
        # stacked road cards / signs with bold red X
        rect(344, 86, 268, 248, 22, DIM, PANEL, 6)
        for y in (148, 206, 264):
            circle(396, y, 18, DIM, PANEL, 4)
            line(434, y, 568, y, colour=DIM, width=6)
        circle(586, 294, 52, RED, PANEL, 7)
        line(562, 270, 610, 318, colour=RED, width=10)
        line(610, 270, 562, 318, colour=RED, width=10)
    elif name == 'fix-export':
        # speed-limit sign with red export arrow into a crisp QR badge
        sign(340, 210, 88, 'normal')
        arrow(444, 210, 68, 0, colour=RED, width=9)
        rect(534, 118, 184, 184, 16, WHITE, PANEL, 7)
        for fx, fy in ((554, 138), (654, 138), (554, 238)):
            rect(fx, fy, 44, 44, 6, RED, PANEL, 5)
            rect(fx + 14, fy + 14, 16, 16, 2, RED, RED, 2)
        for mx, my in ((612, 150), (612, 198), (652, 198), (680, 206), (620, 246), (664, 256)):
            rect(mx, my, 16, 16, 2, WHITE, WHITE, 2)
    elif name.startswith('cluster-'):
        sub = name[8:]
        cluster(210, enabled=True, with_sign=False)
        if sub == 'size':
            sign(478, 210, 46, 'mini')
            arrow(424, 210, -56, 0)
            arrow(532, 210, 56, 0)
        elif sub == 'default':
            circle(478, 210, 56, RED, None, 7)
            circle(478, 210, 10, WHITE, WHITE)
            line(478 - 72, 210, 478 - 38, 210, colour=RED, width=6)
            line(478 + 38, 210, 478 + 72, 210, colour=RED, width=6)
            line(478, 210 - 72, 478, 210 - 38, colour=RED, width=6)
            line(478, 210 + 38, 478, 210 + 72, colour=RED, width=6)
        else:
            dx, dy = {'left': (-74, 0), 'right': (74, 0), 'up': (0, -58), 'down': (0, 58)}[sub]
            sx, sy = 478 - dx * 0.45, 210 - dy * 0.45
            sign(sx, sy, 32, 'mini')
            arrow(sx + dx * 0.45, sy + dy * 0.45, dx, dy, width=8)
    elif name.startswith('hud-'):
        sub = name[4:]
        hud()
        if sub == 'keep':
            # BMW pop-up card behind, foreground speed-limit sign in front
            rect(488, 174, 152, 100, 10, DIM, PANEL, 5)
            for y in (200, 224, 248):
                line(510, y, 616, y, colour=DIM, width=5)
            sign(438, 206, 68, 'normal')
        elif sub == 'size':
            sign(478, 210, 58, 'normal')
            arrow(406, 210, -86, 0)
            arrow(550, 210, 86, 0)
        elif sub == 'default':
            circle(478, 210, 67, RED, None, 7)
            circle(478, 210, 11, WHITE, WHITE)
            line(478 - 86, 210, 478 - 46, 210, colour=RED, width=6)
            line(478 + 46, 210, 478 + 86, 210, colour=RED, width=6)
            line(478, 210 - 86, 478, 210 - 46, colour=RED, width=6)
            line(478, 210 + 46, 478, 210 + 86, colour=RED, width=6)
        else:
            dx, dy = {'left': (-112, 0), 'right': (112, 0), 'up': (0, -78), 'down': (0, 78)}[sub]
            sx, sy = 478 - dx * 0.50, 210 - dy * 0.45
            sign(sx, sy, 44, 'normal')
            arrow(sx + dx * 0.44, sy + dy * 0.52, dx, dy)
    elif name == 'log':
        rect(366, 62, 224, 296, 18, WHITE, PANEL, 7)
        for y in (122, 166, 210, 254):
            line(406, y, 548, y, colour=DIM, width=6)
        circle(576, 304, 48, RED, PANEL, 7)
        line(552, 304, 570, 322, 602, 286, colour=WHITE, width=9)
    elif name == 'qr':
        rect(348, 80, 260, 260, 18, WHITE, PANEL, 7)
        # three glowing red QR finder patterns
        for fx, fy in ((378, 110), (518, 110), (378, 250)):
            rect(fx, fy, 60, 60, 8, RED, PANEL, 6)
            rect(fx + 18, fy + 18, 24, 24, 3, RED, RED, 2)
        # data modules balanced across the QR grid
        for mx, my in ((460, 126), (484, 152), (390, 194), (424, 194), (460, 186), (492, 186),
                       (528, 198), (560, 198), (406, 224), (462, 224), (506, 224), (546, 232),
                       (468, 262), (512, 262), (552, 272), (518, 294)):
            rect(mx, my, 20, 20, 3, WHITE, WHITE, 2)
    elif name in ('map', 'map-download', 'map-update'):
        # globe with latitude/longitude lines
        gx, gy, gr = 456 if name != 'map' else 478, 210, 124
        circle(gx, gy, gr, WHITE, PANEL, 7)
        draw.ellipse(box(gx - gr * 0.48, gy - gr, gr * 0.96, 2 * gr), None, DIM, round(4 * S))
        line(gx - gr + 6, gy, gx + gr - 6, gy, colour=DIM, width=4)
        line(gx - gr * 0.85, gy - gr * 0.46, gx + gr * 0.85, gy - gr * 0.46, colour=DIM, width=4)
        line(gx - gr * 0.85, gy + gr * 0.46, gx + gr * 0.85, gy + gr * 0.46, colour=DIM, width=4)
        if name == 'map':
            sign(gx + 86, gy + 74, 58, 'mini')
        elif name == 'map-download':
            circle(gx + 102, gy + 72, 56, RED, PANEL, 7)
            arrow(gx + 102, gy + 40, 0, 64, colour=RED, width=9)
        else:
            circle(gx + 102, gy + 72, 56, RED, PANEL, 7)
            draw.arc(box(gx + 72, gy + 42, 60, 60), -40, 250, WHITE, round(7 * S))
            line(gx + 114, gy + 36, gx + 128, gy + 54, gx + 108, gy + 58, colour=RED, width=7)


NAMES = (
    'both cluster hud off '
    'over-off over-red nolimit-hide nolimit-dashes cam-on cam-off '
    'fix-map fix-set fix-export fix-undo fix-clear '
    'cluster-size cluster-left cluster-right cluster-up cluster-down cluster-default '
    'hud-keep hud-size hud-left hud-right hud-up hud-down hud-default '
    'log qr map map-download map-update'
).split()


def main():
    global draw
    OUT.mkdir(parents=True, exist_ok=True)
    use_quant = True
    try:
        Image.new('RGBA', (2, 2)).quantize(16, method=Image.Quantize.LIBIMAGEQUANT)
    except ValueError:
        use_quant = False
    for name in NAMES:
        layer = Image.new('RGBA', (W * S, H * S))
        draw = ImageDraw.Draw(layer)
        draw_preview(name)
        icon = layer.resize((W, H), Image.Resampling.LANCZOS)
        glow = Image.new('RGBA', (W, H), '#db291f')
        glow.putalpha(icon.getchannel('A').filter(ImageFilter.GaussianBlur(19)).point(lambda a: a // 3))
        canvas = Image.new('RGBA', (W, 639))
        canvas.alpha_composite(glow)
        canvas.alpha_composite(icon)
        out_img = canvas.quantize(192, method=Image.Quantize.LIBIMAGEQUANT) if use_quant else canvas
        out_img.save(OUT / f'preview-{name}.png', optimize=True)
    total = sum((OUT / f'preview-{n}.png').stat().st_size for n in NAMES)
    print(f'generated {len(NAMES)} preview PNGs in {OUT} ({total // 1024} KiB total)')


if __name__ == '__main__':
    main()
