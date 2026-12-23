"""Stamp the Monomem mark and the Calas by-line onto the brand images, and write the app icons.

The Monomem mark is "Shared M": two arms (two AI apps) that meet at one dot (the one memory they share). Its geometry
lives here and nowhere else. This script draws every picture of it and writes its SVG form into src/ui/assets.ts, so
the vector and the PNGs cannot drift apart.

The Calas mark (calas-vault Brand/dc-logo, the crescent WITH its diagonal stroke: the stroke is part of the logo, not
an artifact) is never redrawn. It is taken from the official PNG you pass in, made white (the official mark on dark),
and placed small beside "BY CALAS AUTOMATIONS".

Safe to run again: every area it paints is cleared first. Run with a Python that has Pillow:
  ~/tools/motion-venv/Scripts/python.exe scripts/stamp-brand-marks.py <path to dc-logo-2048.png>
"""
import base64
import io
import re
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
NAVY = (11, 46, 69)
NAVY_HEX = "#%02X%02X%02X" % NAVY  # #0B2E45
BLUE = "#155F87"
WHITE = (255, 255, 255)
SLATE = (159, 179, 196)  # the subtitle colour on the brand images

# The mark, in a 64 x 64 box: two arms drawn as round-ended strokes, and one dot.
BOX = 64
ARMS = [[(12, 50), (12, 16), (22.6, 28.3)], [(52, 50), (52, 16), (41.4, 28.3)]]
STROKE = 7.5
DOT = (32, 39.5, 7.6)  # centre x, centre y, radius
INK_WIDTH = 47.5  # how wide the ink is, in box units (8.25 to 55.75)

# The app icon is a 512-unit navy square with rounded corners; the mark's box sits 72 units in, 5.75x.
ICON_RADIUS, ICON_INSET, ICON_SCALE = 112, 72, 5.75

BYLINE = "BY CALAS AUTOMATIONS"
BYLINE_FONT = "C:/Windows/Fonts/seguisb.ttf"  # Segoe UI Semibold: the images are set in Segoe UI

# For each image: the box that held the old mark, the new mark's ink width and centre, the Calas mark's top-left and
# height, the by-line's letter size, and the box to clear for the by-line (it also covers any older credit line).
IMAGES = [
    {
        "path": "docs/brand/monomem-banner.png",
        "old_mark": (90, 50, 360, 310),
        "mark": (210, (205, 180)),
        "calas": ((405, 283), 34),
        "letters": 22,
        "byline_box": (395, 272, 1000, 328),
    },
    {
        "path": "docs/brand/social-preview.png",
        "old_mark": (90, 170, 280, 420),  # stops short of the wordmark, which starts at x = 294
        "mark": (160, (180, 290)),
        "calas": ((295, 512), 36),
        "letters": 24,
        "byline_box": (285, 500, 1240, 562),
    },
]


def mark_svg(colour: str) -> str:
    """The mark as SVG shapes in its 64 x 64 box."""
    arms = "".join("M" + "L".join(f"{x:g} {y:g}" for x, y in arm) for arm in ARMS)
    cx, cy, r = DOT
    return (
        f'<g fill="none" stroke="{colour}" stroke-width="{STROKE:g}" stroke-linecap="round" stroke-linejoin="round">'
        f'<path d="{arms}"/><circle cx="{cx:g}" cy="{cy:g}" r="{r:g}" fill="{colour}" stroke="none"/></g>'
    )


def icon_svg() -> str:
    """The app icon as SVG: a navy square with rounded corners, the white mark inside."""
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="{ICON_RADIUS}" fill="{NAVY_HEX}"/>'
        f'<g transform="translate({ICON_INSET} {ICON_INSET}) scale({ICON_SCALE:g})">{mark_svg("#fff")}</g></svg>'
    )


def mark_mask(scale: float) -> Image.Image:
    """The mark as an alpha mask, `scale` pixels per box unit. Drawn at 4x and averaged down, so the edges are smooth."""
    k = 4
    size = round(BOX * scale)
    s = size * k / BOX
    big = Image.new("L", (size * k, size * k), 0)
    d = ImageDraw.Draw(big)
    r = STROKE * s / 2
    for arm in ARMS:
        points = [(x * s, y * s) for x, y in arm]
        d.line(points, fill=255, width=round(STROKE * s))
        for x, y in points:  # round ends, and a round elbow
            d.ellipse((x - r, y - r, x + r, y + r), fill=255)
    cx, cy, cr = (v * s for v in DOT)
    d.ellipse((cx - cr, cy - cr, cx + cr, cy + cr), fill=255)
    return big.reduce(k)


def mark_ink(width: int) -> Image.Image:
    """The mark's mask cropped to its ink, `width` pixels wide."""
    mask = mark_mask(width / INK_WIDTH)
    return mask.crop(mask.getbbox())


def calas_mask(official: Image.Image, height: int) -> Image.Image:
    """The official Calas mark's own shape (its alpha), `height` pixels tall."""
    alpha = official.convert("RGBA").split()[3]
    alpha = alpha.crop(alpha.getbbox())
    return alpha.resize((round(alpha.width * height / alpha.height), height), Image.LANCZOS)


def stamp(target: dict, official: Image.Image) -> None:
    path = ROOT / target["path"]
    im = Image.open(path).convert("RGB")
    ground = im.getpixel((2, 2))  # the image's own background, so a cleared box leaves no visible edge
    d = ImageDraw.Draw(im)

    d.rectangle(target["old_mark"], fill=ground)
    width, (cx, cy) = target["mark"]
    mark = mark_ink(width)
    im.paste(WHITE, (cx - mark.width // 2, cy - mark.height // 2), mark)

    d.rectangle(target["byline_box"], fill=ground)
    (x, y), height = target["calas"]
    calas = calas_mask(official, height)
    im.paste(WHITE, (x, y), calas)
    font = ImageFont.truetype(BYLINE_FONT, target["letters"])
    _, top, _, bottom = d.textbbox((0, 0), "B", font=font)
    tx = x + calas.width + target["letters"] * 0.6
    ty = y + (height - (bottom - top)) / 2 - top  # capitals centred on the Calas mark
    for letter in BYLINE:  # letter by letter: Pillow has no letter spacing
        d.text((tx, ty), letter, fill=SLATE, font=font)
        tx += d.textlength(letter, font=font) + target["letters"] * 0.12

    im.save(path)
    print(f"{target['path']}: Monomem mark {mark.width}x{mark.height}, Calas by-line")


def app_icon(size: int) -> bytes:
    """The picture icon_svg() describes, as a PNG `size` pixels wide."""
    k = 4
    big = Image.new("RGBA", (size * k, size * k), (0, 0, 0, 0))
    ImageDraw.Draw(big).rounded_rectangle((0, 0, size * k - 1, size * k - 1), radius=ICON_RADIUS * size * k // 512, fill=NAVY + (255,))
    icon = big.reduce(k)
    inset = round(ICON_INSET * size / 512)
    icon.paste(WHITE + (255,), (inset, inset), mark_mask(ICON_SCALE * size / 512))
    out = io.BytesIO()
    icon.save(out, "PNG", optimize=True)
    return out.getvalue()


def put(rel: str, pattern: str, value: str) -> None:
    """Replace the one place `pattern` matches in a source file (group 1 + value + group 2), keeping its line endings."""
    path = ROOT / rel
    with open(path, encoding="utf8", newline="") as f:
        text = f.read()
    text, n = re.subn(pattern, lambda m: m.group(1) + value + m.group(2), text)
    assert n == 1, f"{pattern!r} matched {n} times in {rel}"
    with open(path, "w", encoding="utf8", newline="") as f:
        f.write(text)


def embed_png(rel: str, name: str, png: bytes) -> None:
    put(rel, rf'(export const {name} = Buffer\.from\(\s*")[A-Za-z0-9+/=]+(")', base64.b64encode(png).decode())


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    official = Image.open(sys.argv[1])

    for target in IMAGES:
        stamp(target, official)

    # The mark alone, 48 px tall, on nothing. "gold" is a historic file name: the mark on dark is white.
    for rel, colour in [("docs/brand/mark-gold-48.png", WHITE), ("docs/brand/mark-navy-48.png", NAVY)]:
        mask = mark_ink(55)  # 55 px wide is 48 px tall
        alone = Image.new("RGBA", mask.size, colour + (0,))
        alone.putalpha(mask)
        alone.save(ROOT / rel)
        print(f"{rel}: Monomem mark {mask.width}x{mask.height}")
    (ROOT / "docs/brand/monomem-mark.svg").write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {BOX} {BOX}" role="img" aria-label="Monomem">{mark_svg(BLUE)}</svg>\n',
        encoding="utf8",
        newline="\n",
    )
    print("docs/brand/monomem-mark.svg: the mark as a vector, Calas blue")

    favicon = app_icon(64)
    (ROOT / "docs/brand/favicon-64.png").write_bytes(favicon)
    embed_png("src/dashboard.ts", "FAVICON_PNG", favicon)
    embed_png("src/ui/assets.ts", "ICON_192_PNG", app_icon(192))
    embed_png("src/ui/assets.ts", "ICON_512_PNG", app_icon(512))
    put("src/ui/assets.ts", r"(export const MARK_WHITE = ')[^']*(';)", mark_svg("#fff"))
    put("src/ui/assets.ts", r"(export const ICON_SVG = ')[^']*(';)", icon_svg())
    print("favicon-64.png, FAVICON_PNG, ICON_192_PNG, ICON_512_PNG, MARK_WHITE and ICON_SVG written")


if __name__ == "__main__":
    main()
