"""Renders high-detail pixel-art 3D planet + satellites NSIS installer bitmaps
matching Jarvis's main 3D Holo Core design (src/renderer/src/components/Orb.tsx).

Outputs:
  build/installer-sidebar.bmp  (164x314, 24-bit uncompressed BMP, dark pixel HUD)
  build/installer-header.bmp   (150x57,  24-bit uncompressed BMP, pure #FFFFFF white bg)
"""
from __future__ import annotations

import argparse
import math
from pathlib import Path
from typing import Tuple

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "build"

TAU = math.pi * 2.0

# 4x4 Bayer matrix for authentic pixel-art ordered dithering (matches Orb.tsx)
BAYER = (
    (0, 8, 2, 10),
    (12, 4, 14, 6),
    (3, 11, 1, 9),
    (15, 7, 13, 5),
)

RGB = Tuple[float, float, float]


def mix(a: RGB, b: RGB, t: float) -> RGB:
    t = max(0.0, min(1.0, t))
    return (
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    )


def blend_px(img: Image.Image, x: int, y: int, col: RGB, alpha: float) -> None:
    w, h = img.size
    if x < 0 or y < 0 or x >= w or y >= h or alpha <= 0.0:
        return
    a = max(0.0, min(1.0, alpha))
    bg = img.getpixel((x, y))
    out = (
        int(round(bg[0] * (1.0 - a) + col[0] * a)),
        int(round(bg[1] * (1.0 - a) + col[1] * a)),
        int(round(bg[2] * (1.0 - a) + col[2] * a)),
    )
    img.putpixel((x, y), out)


def rect_px(img: Image.Image, x: int, y: int, col: RGB, alpha: float, size: int = 1) -> None:
    for dy in range(size):
        for dx in range(size):
            blend_px(img, x + dx, y + dy, col, alpha)


def rot_x(v: Tuple[float, float, float], a: float) -> Tuple[float, float, float]:
    c, s = math.cos(a), math.sin(a)
    return (v[0], v[1] * c - v[2] * s, v[1] * s + v[2] * c)


def rot_y(v: Tuple[float, float, float], a: float) -> Tuple[float, float, float]:
    c, s = math.cos(a), math.sin(a)
    return (v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c)


def rot_z(v: Tuple[float, float, float], a: float) -> Tuple[float, float, float]:
    c, s = math.cos(a), math.sin(a)
    return (v[0] * c - v[1] * s, v[0] * s + v[1] * c, v[2])


def load_font(path: str, size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(path, size=size)


def render_holo_planet_grid(grid: int, bg_rgb: RGB) -> Image.Image:
    """Render the signature Jarvis 3D Holo Core planet with tilted rings & satellites
    onto a crisp square logical pixel grid (dark background)."""
    img = Image.new("RGB", (grid, grid), tuple(int(v) for v in bg_rgb))
    cx = grid // 2
    cy = grid // 2
    R = grid * 0.445
    fov = 2.85

    accent: RGB = (56, 214, 255)
    deep: RGB = (10, 48, 76)
    mid_cyan: RGB = (22, 138, 184)
    ice: RGB = (240, 251, 255)
    spark_hi: RGB = (205, 247, 255)

    def project(v: Tuple[float, float, float]):
        scale = fov / (fov - v[2])
        return cx + v[0] * R * scale, cy + v[1] * R * scale, scale, (v[2] + 1.1) / 2.2

    # 1. Soft radial deep-space aura + Bayer-dithered cyan halo
    aura_r = R * 0.92
    for y in range(grid):
        for x in range(grid):
            dist = math.hypot(x - cx, y - cy) / aura_r
            if dist < 1.0:
                falloff = (1.0 - dist) ** 2.2
                b = (BAYER[y & 3][x & 3] + 0.5) / 16.0
                base_a = falloff * 0.22
                blend_px(img, x, y, (14, 66, 102), base_a)
                if dist < 0.78 and falloff * 0.9 > b * 0.85:
                    blend_px(img, x, y, accent, falloff * 0.16)

    back_dots = []
    front_dots = []

    def push_dot(x, y, z, col, alpha, size=1, sparkle=False):
        item = (z, x, y, col, alpha, size, sparkle)
        if z < 0:
            back_dots.append(item)
        else:
            front_dots.append(item)

    # 2. Five tilted 3D gyroscopic segmented orbital rings (ported from Orb.tsx)
    gyro_rings = [
        (0.95, 0.34, 0.18, 0.42, 6, 0.22, True, 0.80),
        (0.83, 1.06, -0.34, -0.58, 4, 0.34, False, 0.84),
        (0.71, -0.84, 0.56, 1.05, 5, 0.28, False, 0.86),
        (0.59, 0.62, 1.08, -0.25, 3, 0.40, False, 0.90),
        (0.47, -1.16, -0.72, 0.75, 4, 0.30, False, 0.94),
    ]
    for idx, (rad, tilt_x, tilt_y, rot0, segs, gap, ticks, alpha_mul) in enumerate(gyro_rings):
        seg_len = TAU / segs
        for s in range(segs):
            a0 = rot0 + s * seg_len + gap / 2.0
            a1 = rot0 + (s + 1) * seg_len - gap / 2.0
            pulse_pos = (0.28 + idx * 0.17 + s * 0.29) % 1.0
            samples = 38
            for i in range(samples + 1):
                frac = i / samples
                a = a0 + (a1 - a0) * frac
                v = (math.cos(a) * rad, math.sin(a) * rad, 0.0)
                v = rot_x(v, tilt_x)
                v = rot_y(v, tilt_y)
                sx, sy, _sc, depth = project(v)
                if depth < 0.36 and i % 2 == 1:
                    continue
                d_pulse = abs(frac - pulse_pos)
                spark = (1.0 - d_pulse / 0.09) if d_pulse < 0.09 else 0.0
                shade = max(0.20, min(1.0, depth * 0.92 + 0.14))
                col = mix(accent, ice, spark * 0.82) if (spark > 0.35 and depth > 0.45) else mix(deep, accent, shade)
                alpha = alpha_mul * (0.30 + 0.70 * shade)
                push_dot(sx, sy, v[2], col, alpha, size=1, sparkle=(spark > 0.86 and depth > 0.65))

        if ticks:
            tick_n = 48
            for i in range(tick_n):
                a = (i / tick_n) * TAU + rot0 * 0.5
                major = (i % 4 == 0)
                r1 = rad * 1.02
                r2 = rad * (1.09 if major else 1.05)
                for rr in ((r1, (r1 + r2) / 2.0, r2) if major else (r1,)):
                    v = (math.cos(a) * rr, math.sin(a) * rr, 0.0)
                    v = rot_x(v, tilt_x)
                    v = rot_y(v, tilt_y)
                    sx, sy, _sc, depth = project(v)
                    shade = max(0.18, min(1.0, depth))
                    push_dot(sx, sy, v[2], accent, (0.68 if major else 0.28) * shade, size=1)

    # 3. Tilted equatorial radial telemetry bars
    bar_n = 44
    eq_tilt_x = 0.74
    eq_tilt_z = 0.16
    for i in range(bar_n):
        a = (i / bar_n) * TAU - 0.3
        wave = 0.5 + 0.5 * math.sin(i * 0.55 + 0.7) * math.cos(i * 0.28 - 0.4)
        segs = max(1, int(round(1 + wave * 4)))
        for s in range(segs):
            rr = 0.44 + s * 0.055
            v = (math.cos(a) * rr, math.sin(a) * rr, 0.02 if s % 2 else -0.02)
            v = rot_x(v, eq_tilt_x)
            v = rot_z(v, eq_tilt_z)
            sx, sy, _sc, depth = project(v)
            shade = max(0.22, min(1.0, depth))
            tip = (s == segs - 1 and segs >= 4)
            col = mix(accent, ice, 0.65) if tip else accent
            push_dot(sx, sy, v[2], col, (0.30 + (s / max(1, segs)) * 0.64) * shade, size=1)

    # 4. 96-point Fibonacci geodesic 3D dot shell
    shell_n = 96
    shell_r = 0.40
    golden = math.pi * (3.0 - math.sqrt(5.0))
    for i in range(shell_n):
        y = 1.0 - (i / (shell_n - 1)) * 2.0
        rr = math.sqrt(max(0.0, 1.0 - y * y))
        theta = golden * i
        v = (math.cos(theta) * rr, y, math.sin(theta) * rr)
        v = rot_y(v, 0.52)
        v = rot_x(v, 0.28)
        v = (v[0] * shell_r, v[1] * shell_r, v[2] * shell_r)
        sx, sy, _sc, depth = project(v)
        shade = max(0.20, min(1.0, depth))
        col = mix(accent, ice, (depth - 0.72) * 1.8) if depth > 0.72 else mix(deep, accent, shade)
        push_dot(sx, sy, v[2], col, (0.32 + 0.68 * shade) * 0.85, size=1)

    # 5. Subtle 3D orbital micro-particles
    for i in range(28):
        a = (i / 28.0) * TAU + 0.45
        rr = 0.56 + (i % 5) * 0.095
        tx = (((i * 37) % 100) / 100.0) * 1.4 - 0.7
        tz = (((i * 53) % 100) / 100.0) * 1.4 - 0.7
        v = (math.cos(a) * rr, math.sin(a) * rr, 0.0)
        v = rot_x(v, tx)
        v = rot_z(v, tz)
        sx, sy, _sc, depth = project(v)
        shade = max(0.22, min(1.0, depth))
        bright = (i % 4 == 0 and depth > 0.55)
        col = mix(accent, ice, 0.70) if bright else accent
        push_dot(sx, sy, v[2], col, 0.35 + 0.60 * shade, size=1)

    # 6. Four prominent hero satellites with curved fading orbital trails
    satellites = [
        # (angle, orbit_r, tilt_x, tilt_y, tilt_z, front_size, trail_dir)
        (0.55, 0.94, 0.34, 0.18, 0.0, 2, -1),    # lower-right front hero sat
        (2.45, 0.85, 1.04, -0.34, 0.1, 2, 1),    # upper-left sat
        (5.45, 0.88, -0.58, 0.42, -0.15, 2, -1), # upper-right sat
        (3.85, 0.76, -0.92, -0.50, 0.2, 2, 1),   # lower-left sat
    ]
    for ang, rr, tx, ty, tz, sz, tdir in satellites:
        # 6-dot fading orbital trail behind satellite
        for t in range(1, 7):
            ta = ang + tdir * t * 0.09
            tv = (math.cos(ta) * rr, math.sin(ta) * rr, 0.0)
            tv = rot_x(tv, tx)
            tv = rot_y(tv, ty)
            tv = rot_z(tv, tz)
            tsx, tsy, _sc, tdepth = project(tv)
            tcol = mix(accent, spark_hi, max(0.0, 0.6 - t * 0.1))
            push_dot(tsx, tsy, tv[2], tcol, max(0.14, 0.72 - t * 0.10) * (0.5 + 0.5 * tdepth), size=1)
        # Satellite body
        sv = (math.cos(ang) * rr, math.sin(ang) * rr, 0.0)
        sv = rot_x(sv, tx)
        sv = rot_y(sv, ty)
        sv = rot_z(sv, tz)
        ssx, ssy, _sc, sdepth = project(sv)
        push_dot(ssx, ssy, sv[2] + 0.02, ice, 0.98, size=sz if sdepth > 0.4 else 1, sparkle=(sdepth > 0.48))

    # Draw depth-sorted back dots
    back_dots.sort(key=lambda d: d[0])
    for _z, x, y, col, alpha, size, _sp in back_dots:
        rect_px(img, int(round(x)), int(round(y)), col, alpha, size)

    # 7. 3D shaded pixel planet sphere — solid luminous core with crisp Bayer 4x4 ordered dithering
    core_r = R * 0.315
    bound = int(math.ceil(core_r * 1.44))
    lx, ly, lz = -0.44, -0.46, 0.77
    for dy in range(-bound, bound + 1):
        for dx in range(-bound, bound + 1):
            nx = dx / core_r
            ny = dy / core_r
            r2 = nx * nx + ny * ny
            px = int(round(cx + dx))
            py = int(round(cy + dy))
            bayer = (BAYER[py & 3][px & 3] + 0.5) / 16.0

            if r2 <= 1.0:
                nz = math.sqrt(1.0 - r2)
                ndl = max(0.0, nx * lx + ny * ly + nz * lz)
                fresnel = (1.0 - nz) ** 2.2
                lat = math.asin(max(-1.0, min(1.0, ny)))
                lon = math.atan2(nx, nz) + 0.55
                energy_wave = 0.08 * math.sin(math.sqrt(r2) * 6.5 - 0.8)
                grid_band = (
                    0.06
                    if (abs(math.sin(lat * 4.5)) < 0.08 or abs(math.sin(lon * 3.5)) < 0.07)
                    else 0.0
                )
                lum = min(1.18, 0.24 + ndl * 0.66 + fresnel * 0.38 + energy_wave + grid_band)

                bands = 5
                scaled = lum * bands
                base_b = math.floor(scaled)
                band = base_b + (1 if (scaled - base_b) > bayer else 0)
                q = max(0.0, min(bands, band)) / bands

                if q > 0.86:
                    col = mix(accent, ice, 0.90)
                elif q > 0.66:
                    col = mix(accent, ice, 0.50)
                elif q > 0.44:
                    col = accent
                elif q > 0.24:
                    col = mix(deep, accent, 0.62)
                else:
                    col = mix((10, 42, 68), accent, 0.26)
                img.putpixel((px, py), tuple(int(round(c)) for c in col))
            else:
                dist = math.sqrt(r2)
                if dist < 1.38:
                    fade = 1.0 - (dist - 1.0) / 0.38
                    if fade * 0.84 > bayer:
                        blend_px(img, px, py, accent, fade * 0.64)

    # Draw depth-sorted front dots + sparkles over planet
    front_dots.sort(key=lambda d: d[0])
    for _z, x, y, col, alpha, size, sparkle in front_dots:
        ix, iy = int(round(x)), int(round(y))
        rect_px(img, ix, iy, col, alpha, size)
        if sparkle:
            # Crisp pixel crosshair glint + cyan halo
            blend_px(img, ix - 1, iy, accent, alpha * 0.7)
            blend_px(img, ix + size, iy, accent, alpha * 0.7)
            blend_px(img, ix, iy - 1, accent, alpha * 0.7)
            blend_px(img, ix, iy + size, accent, alpha * 0.7)
            blend_px(img, ix - 2, iy, spark_hi, alpha * 0.35)
            blend_px(img, ix + size + 1, iy, spark_hi, alpha * 0.35)
            blend_px(img, ix, iy - 2, spark_hi, alpha * 0.35)
            blend_px(img, ix, iy + size + 1, spark_hi, alpha * 0.35)

    return img


def render_sidebar() -> Image.Image:
    W, H = 164, 314
    bg = (9, 10, 12)  # #090a0c
    img = Image.new("RGB", (W, H), bg)

    # Subtle radial midnight glow behind the planet
    pcx, pcy = 82, 114
    for y in range(H):
        for x in range(W):
            d = math.hypot((x - pcx) / 96.0, (y - pcy) / 112.0)
            if d < 1.25:
                t = max(0.0, 1.0 - d / 1.25) ** 2.0
                blend_px(img, x, y, (14, 36, 56), t * 0.55)

    # Ultra-faint 4px technical dot matrix
    for y in range(4, H - 4, 4):
        for x in range(4, W - 4, 4):
            d = math.hypot(x - pcx, y - pcy)
            if d > 58:
                blend_px(img, x, y, (28, 48, 66), 0.34)

    # Crisp 1px background pixel stars (deterministic positions)
    stars = [
        (16, 18), (34, 26), (140, 22), (148, 48), (12, 74), (151, 86),
        (20, 152), (145, 166), (14, 206), (150, 214), (24, 242), (138, 250),
        (18, 290), (146, 294), (62, 14), (108, 12), (28, 118), (138, 128),
        (44, 194), (126, 196), (78, 298), (118, 286), (48, 284), (96, 20),
    ]
    for i, (sx, sy) in enumerate(stars):
        col = (210, 242, 255) if i % 4 == 0 else (56, 214, 255) if i % 2 == 0 else (110, 142, 168)
        blend_px(img, sx, sy, col, 0.72 if i % 4 == 0 else 0.42)

    # Paste 2x upscaled pixel-art 3D planet (76x76 -> 152x152)
    planet = render_holo_planet_grid(76, bg).resize((152, 152), Image.Resampling.NEAREST)
    # Composite by treating dark bg pixels softly so dot-matrix glow integrates seamlessly
    ox, oy = pcx - 76, pcy - 76
    for y in range(planet.height):
        for x in range(planet.width):
            pr, pg, pb = planet.getpixel((x, y))
            if pr <= bg[0] + 1 and pg <= bg[1] + 1 and pb <= bg[2] + 1:
                continue
            img.putpixel((ox + x, oy + y), (pr, pg, pb))

    # Crisp 1px HUD corner brackets around sidebar frame
    bcol = (28, 56, 77)
    tip = (56, 214, 255)
    blen = 12
    for cx0, cy0, dx, dy in (
        (6, 6, 1, 1),
        (W - 8, 6, -1, 1),
        (6, H - 7, 1, -1),
        (W - 8, H - 7, -1, -1),
    ):
        for k in range(blen):
            blend_px(img, cx0 + dx * k, cy0, bcol, 0.9)
            blend_px(img, cx0, cy0 + dy * k, bcol, 0.9)
        img.putpixel((cx0, cy0), tip)
        img.putpixel((cx0 + dx, cy0), tip)
        img.putpixel((cx0, cy0 + dy), tip)

    # Subtle 1px right border separating sidebar from white wizard page
    for y in range(H):
        img.putpixel((W - 1, y), (29, 57, 76))

    # Crisp typography via Windows TTF fonts
    draw = ImageDraw.Draw(img)
    title_font = load_font(r"C:\Windows\Fonts\consolab.ttf", 17)
    sub_font = load_font(r"C:\Windows\Fonts\segoeui.ttf", 12)

    title = "J A R V I S"
    tw = draw.textlength(title, font=title_font)
    tx = (W - tw) / 2.0
    ty = 219
    draw.text((tx, ty + 1), title, font=title_font, fill=(14, 72, 102))
    draw.text((tx, ty), title, font=title_font, fill=(56, 214, 255))

    # Crisp pixel divider line with glowing center pip
    div_y = 247
    for x in range(55, 109):
        img.putpixel((x, div_y), (29, 69, 94))
    for x in range(79, 85):
        img.putpixel((x, div_y), (56, 214, 255))
    img.putpixel((81, div_y), (218, 248, 255))
    img.putpixel((82, div_y), (218, 248, 255))

    for line, ly in (("голосовой ИИ-агент", 256), ("для Windows", 272)):
        lw = draw.textlength(line, font=sub_font)
        draw.text(((W - lw) / 2.0, ly), line, font=sub_font, fill=(155, 165, 180))

    return img


def render_mini_planet_white_bg(grid: int) -> Image.Image:
    """High-contrast pixel-art 3D planet + 2 tilted rings + 3 satellites on pure #FFFFFF."""
    white = (255, 255, 255)
    img = Image.new("RGB", (grid, grid), white)
    cx = grid // 2
    cy = grid // 2
    R = grid * 0.455
    fov = 2.85

    navy: RGB = (10, 34, 56)
    ocean: RGB = (14, 110, 158)
    cyan: RGB = (30, 178, 228)
    ice: RGB = (214, 247, 255)
    ring_dark: RGB = (16, 78, 118)

    def project(v):
        scale = fov / (fov - v[2])
        return cx + v[0] * R * scale, cy + v[1] * R * scale, (v[2] + 1.1) / 2.2

    back = []
    front = []

    def push(x, y, z, col, alpha=1.0):
        (back if z < 0 else front).append((z, x, y, col, alpha))

    # Two bold tilted orbital rings (higher sampling for crisp 50x50 grid)
    rings = [
        (0.92, 1.08, -0.30, 0.25, 0.92),
        (0.76, -0.90, 0.50, 0.90, 0.82),
    ]
    for rad, tx, ty, rot0, alpha in rings:
        for i in range(140):
            if (i // 18) % 2 == 1 and (i % 18) < 3:
                continue
            a = rot0 + (i / 140.0) * TAU
            v = (math.cos(a) * rad, math.sin(a) * rad, 0.0)
            v = rot_x(v, tx)
            v = rot_y(v, ty)
            sx, sy, depth = project(v)
            col = mix(cyan, ring_dark, max(0.0, min(1.0, 1.0 - depth * 0.72)))
            push(sx, sy, v[2], col, alpha * (0.48 + 0.52 * depth))

    # Three crisp orbiting satellites (2x2 core + 1px cyan glint)
    sats = [
        (0.45, 0.92, 1.08, -0.30),
        (3.50, 0.92, 1.08, -0.30),
        (5.55, 0.76, -0.90, 0.50),
    ]
    for ang, rad, tx, ty in sats:
        v = (math.cos(ang) * rad, math.sin(ang) * rad, 0.0)
        v = rot_x(v, tx)
        v = rot_y(v, ty)
        sx, sy, _d = project(v)
        for dy in (0, 1):
            for dx in (0, 1):
                push(sx + dx, sy + dy, v[2] + 0.06, navy, 1.0)
        push(sx - 1, sy, v[2] + 0.05, cyan, 0.9)
        push(sx + 2, sy, v[2] + 0.05, cyan, 0.9)
        push(sx, sy - 1, v[2] + 0.05, cyan, 0.9)
        push(sx, sy + 2, v[2] + 0.05, cyan, 0.9)

    back.sort(key=lambda d: d[0])
    for _z, x, y, col, a in back:
        blend_px(img, int(round(x)), int(round(y)), col, a)

    # Shaded 3D pixel sphere with crisp navy rim & cyan highlight
    core_r = R * 0.44
    bound = int(math.ceil(core_r)) + 1
    lx, ly, lz = -0.45, -0.45, 0.77
    for dy in range(-bound, bound + 1):
        for dx in range(-bound, bound + 1):
            nx = dx / core_r
            ny = dy / core_r
            r2 = nx * nx + ny * ny
            if r2 > 1.0:
                continue
            px = int(round(cx + dx))
            py = int(round(cy + dy))
            nz = math.sqrt(1.0 - r2)
            ndl = max(0.0, nx * lx + ny * ly + nz * lz)
            bayer = (BAYER[py & 3][px & 3] + 0.5) / 16.0
            rim = 1.0 - nz
            if rim > 0.68:
                col = navy
            else:
                lum = min(1.0, 0.14 + ndl * 0.92)
                scaled = lum * 4.0
                q = (math.floor(scaled) + (1 if (scaled - math.floor(scaled)) > bayer else 0)) / 4.0
                if q > 0.82:
                    col = ice
                elif q > 0.55:
                    col = cyan
                elif q > 0.28:
                    col = ocean
                else:
                    col = navy
            img.putpixel((px, py), tuple(int(round(c)) for c in col))

    front.sort(key=lambda d: d[0])
    for _z, x, y, col, a in front:
        blend_px(img, int(round(x)), int(round(y)), col, a)

    return img


def render_header() -> Image.Image:
    W, H = 150, 57
    white = (255, 255, 255)
    img = Image.new("RGB", (W, H), white)

    # Pure white background seamlessly matches standard white NSIS wizard header bar.
    # Crisp 50x50 1:1 logical pixel planet (finer detail than 2x blocky upscale).
    mini = render_mini_planet_white_bg(50)
    img.paste(mini, (95, 3))

    draw = ImageDraw.Draw(img)
    font = load_font(r"C:\Windows\Fonts\consolab.ttf", 13)
    label = "JARVIS"
    x = 28.0
    y = 22.0
    for ch in label:
        draw.text((x, y), ch, font=font, fill=(11, 22, 38))
        x += draw.textlength(ch, font=font) + 3.0

    return img


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--preview-dir", type=Path, default=None, help="Optional folder for 2x PNG previews")
    args = ap.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)

    sidebar = render_sidebar()
    header = render_header()

    sidebar_bmp = OUT_DIR / "installer-sidebar.bmp"
    header_bmp = OUT_DIR / "installer-header.bmp"
    sidebar.save(sidebar_bmp, format="BMP")
    header.save(header_bmp, format="BMP")

    if args.preview_dir is not None:
        args.preview_dir.mkdir(parents=True, exist_ok=True)
        sidebar.resize((sidebar.width * 2, sidebar.height * 2), Image.Resampling.NEAREST).save(
            args.preview_dir / "sidebar-preview.png"
        )
        header.resize((header.width * 2, header.height * 2), Image.Resampling.NEAREST).save(
            args.preview_dir / "header-preview.png"
        )

    print(f"sidebar: {sidebar.size} mode={sidebar.mode} bytes={sidebar_bmp.stat().st_size}")
    print(f"header:  {header.size} mode={header.mode} bytes={header_bmp.stat().st_size} pixel0={header.getpixel((0, 0))}")


if __name__ == "__main__":
    main()
