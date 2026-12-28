"""Generates crisp high-DPI brand icons, Windows .ico, Inno Setup wizard bitmaps,
macOS AppIcon.png / TrayTemplate PNGs, and social OG preview for Noetrel Core."""
import math
import os
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent


def draw_core_icon(size: int, rounded: bool = True) -> Image.Image:
    # Supersample 4x for razor-sharp anti-aliased edges
    s = size * 4
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Background rounded square
    bg = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    bdraw = ImageDraw.Draw(bg)
    pad = int(s * (0.06 if rounded else 0.0))
    rad = int(s * 0.22) if rounded else 0
    bdraw.rounded_rectangle([pad, pad, s - pad, s - pad], radius=rad, fill=(14, 17, 22, 255))

    # Subtle cyan glow in center
    glow = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    gdraw = ImageDraw.Draw(glow)
    cx, cy = s // 2, s // 2
    r_glow = int(s * 0.34)
    gdraw.ellipse([cx - r_glow, cy - r_glow, cx + r_glow, cy + r_glow], fill=(34, 211, 238, 64))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=int(s * 0.12)))

    mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(mask).rounded_rectangle([pad, pad, s - pad, s - pad], radius=rad, fill=255)
    img.paste(bg, (0, 0), mask)
    img = Image.alpha_composite(img, Image.composite(glow, Image.new("RGBA", (s, s), (0, 0, 0, 0)), mask))
    draw = ImageDraw.Draw(img)

    # Outer precision hexagon
    def hex_pts(radius: float):
        return [
            (cx + radius * math.cos(math.radians(a)), cy + radius * math.sin(math.radians(a)))
            for a in (-90, -30, 30, 90, 150, 210)
        ]

    outer = hex_pts(s * 0.37)
    inner = hex_pts(s * 0.27)
    draw.polygon(outer, outline=(34, 211, 238, 240), width=max(4, int(s * 0.036)))
    draw.polygon(inner, outline=(59, 130, 246, 120), width=max(2, int(s * 0.015)))

    # Vertex nodes
    for px, py in (outer[0], outer[3]):
        nr = int(s * 0.03)
        draw.ellipse([px - nr, py - nr, px + nr, py + nr], fill=(34, 211, 238, 255))

    # Geometric "N" mark in crisp white
    sw = max(6, int(s * 0.056))
    x1, x2 = int(s * 0.34), int(s * 0.54)
    y_top, y_bot = int(s * 0.36), int(s * 0.64)
    draw.line([(x1, y_bot), (x1, y_top), (x2, y_bot), (x2, y_top)], fill=(238, 244, 250, 255), width=sw, joint="curve")

    # Geometric "C" arc in electric cyan
    c_box = [int(s * 0.56), int(s * 0.37), int(s * 0.77), int(s * 0.63)]
    draw.arc(c_box, start=48, end=312, fill=(34, 211, 238, 255), width=sw)

    return img.resize((size, size), Image.Resampling.LANCZOS)


def draw_tray_template(size: int) -> Image.Image:
    s = size * 4
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    cx, cy = s // 2, s // 2
    pts = [
        (cx + s * 0.41 * math.cos(math.radians(a)), cy + s * 0.41 * math.sin(math.radians(a)))
        for a in (-90, -30, 30, 90, 150, 210)
    ]
    draw.polygon(pts, outline=(0, 0, 0, 255), width=max(4, int(s * 0.08)))
    sw = max(4, int(s * 0.09))
    draw.line([(int(s * 0.36), int(s * 0.65)), (int(s * 0.36), int(s * 0.35)), (int(s * 0.64), int(s * 0.65)), (int(s * 0.64), int(s * 0.35))], fill=(0, 0, 0, 255), width=sw)
    return img.resize((size, size), Image.Resampling.LANCZOS)


def make_wizard_bmp(w: int, h: int, icon: Image.Image) -> Image.Image:
    img = Image.new("RGB", (w, h), (14, 17, 22))
    draw = ImageDraw.Draw(img)
    # Subtle accent bar on left
    draw.rectangle([0, 0, max(4, w // 32), h], fill=(34, 211, 238))
    ic_size = min(w - 24, h - 24, int(w * 0.68))
    resized = icon.resize((ic_size, ic_size), Image.Resampling.LANCZOS)
    img.paste(resized, ((w - ic_size) // 2, (h - ic_size) // 2), resized)
    return img


def main():
    for d in [
        ROOT / "desktop" / "windows" / "src",
        ROOT / "desktop" / "windows" / "installer",
        ROOT / "desktop" / "mac",
        ROOT / "web",
        ROOT / "assets",
    ]:
        d.mkdir(parents=True, exist_ok=True)

    icon_1024 = draw_core_icon(1024, rounded=True)
    icon_1024.save(ROOT / "desktop" / "mac" / "AppIcon.png")
    icon_1024.resize((512, 512), Image.Resampling.LANCZOS).save(ROOT / "web" / "core-mark.png")
    icon_1024.resize((64, 64), Image.Resampling.LANCZOS).save(ROOT / "web" / "favicon.png")

    # Multi-resolution Windows ICO
    icon_1024.save(
        ROOT / "desktop" / "windows" / "src" / "core.ico",
        format="ICO",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )

    # Inno Setup modern wizard bitmaps
    make_wizard_bmp(164, 314, icon_1024).save(ROOT / "desktop" / "windows" / "installer" / "wizard-large.bmp", format="BMP")
    make_wizard_bmp(55, 58, icon_1024).save(ROOT / "desktop" / "windows" / "installer" / "wizard-small.bmp", format="BMP")

    # macOS Tray template
    draw_tray_template(18).save(ROOT / "desktop" / "mac" / "TrayTemplate.png")
    draw_tray_template(36).save(ROOT / "desktop" / "mac" / "TrayTemplate@2x.png")

    # Copy generated hero art if present in scratch/artifact dir
    hero_src = Path(r"C:\Users\faren\.gemini\antigravity\brain\771fe1ef-a3dc-4b2a-b3a9-07386ea4ee3a\noetrel_core_hero_1798473957171.jpg")
    if hero_src.exists():
        hero = Image.open(hero_src).convert("RGB")
        hero.save(ROOT / "assets" / "noetrel-core-hero.webp", format="WEBP", quality=88)
        hero.resize((1280, 640), Image.Resampling.LANCZOS).save(ROOT / "assets" / "noetrel-core-og.png", format="PNG")
    print("Generated all Noetrel Core brand icons, installer bitmaps, and hero assets.")


if __name__ == "__main__":
    main()
