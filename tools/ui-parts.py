"""
Splits wide UI pieces into left cap / centre ornament / right cap / 1-px-wide middle strip, so CSS can
build buttons and bars of any width without stretching the gems and leaves:

    background: url(X-l) left / auto 100% no-repeat, url(X-r) right / auto 100% no-repeat,
                url(X-c) center / auto 100% no-repeat, url(X-m) center / 100% 100% no-repeat;

Run after tools/slice-ui.py:  python tools/ui-parts.py
"""
import os
from PIL import Image

ART = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "web", "assets", "art")

# name: (left cap, right cap, centre ornament width, x of a plain column for the stretch strip) as fractions of width
PARTS = {
    "ui-btnTeal": (0.18, 0.18, 0.12, 0.25),
    "ui-btnViolet": (0.18, 0.18, 0.12, 0.25),
    "ui-pillGold": (0.2, 0.2, 0.12, 0.3),
    "ui-pillStone": (0.2, 0.2, 0.12, 0.3),
    "ui-pillViolet": (0.2, 0.2, 0.12, 0.3),
    "ui-plaque": (0.12, 0.12, 0.3, 0.22),
    "ui-tag": (0.2, 0.2, 0, 0.3),
    "ui-ribbon": (0.1, 0.1, 0, 0.3),
    "ui-objective": (0.25, 0.1, 0, 0.4),
    "ui-bar": (0.12, 0.12, 0, 0.3),
    "ui-hpBar": (0.1, 0.1, 0, 0.3),
}

# Ornamented gold buttons: the centre gem/leaves and the bottom point must not stretch, and a 2-px column
# cannot be taken from under the leaves. The middle ("-mid") is rebuilt from the button's own pieces: a
# clean column of the top and bottom mouldings (uniform horizontally, so they stretch cleanly) around the
# plain body texture. The ornaments are cut out as overlays ("-ct" top, "-cb" bottom) with soft edges.
# name: (cap px, clean column x, top moulding ends y, bottom moulding starts y, ornament x0..x1, point x0..x1)
BODY_PARTS = {
    "ui-btnGold": (78, 70, 60, 142, (82, 306), (150, 238)),
    "ui-btnPressed": (76, 68, 60, 142, (80, 300), (146, 234)),
}


def fade(img, top=0, bottom=0):
    """Fade the alpha of the first `top` / last `bottom` rows so an overlay melts into what is under it."""
    w, h = img.size
    px = img.load()
    for y in range(h):
        k = 1.0
        if top and y < top:
            k = y / top
        if bottom and y >= h - bottom:
            k = min(k, (h - 1 - y) / bottom)
        if k < 1:
            for x in range(w):
                r, g, b, a = px[x, y]
                px[x, y] = (r, g, b, int(a * k))
    return img


def body_parts(name, cap, col, ytop, ybot, orn, point):
    p = os.path.join(ART, name + ".webp")
    if not os.path.exists(p):
        return
    im = Image.open(p).convert("RGBA")
    w, h = im.size
    save = lambda img, suffix: img.save(os.path.join(ART, name + suffix + ".webp"), "WEBP", quality=90, method=6)
    save(im.crop((0, 0, cap, h)), "-l")
    save(im.crop((w - cap, 0, w, h)), "-r")
    mw = w - 2 * cap
    mid = Image.new("RGBA", (mw, h))
    mid.paste(im.crop((col, 0, col + 1, ytop)).resize((mw, ytop)), (0, 0))
    mid.paste(im.crop((cap, ytop, w - cap, ybot)), (0, ytop))
    mid.paste(im.crop((col, ybot, col + 1, h)).resize((mw, h - ybot)), (0, ybot))
    save(mid, "-mid")
    save(fade(im.crop((orn[0], 0, orn[1], ytop + 6)), bottom=8), "-ct")
    save(fade(im.crop((point[0], ybot - 4, point[1], h)), top=6), "-cb")
    print(name, w, h, "caps", cap, "mid", mw, "ornament", orn, "point", point)


def main():
    for name, args in BODY_PARTS.items():
        body_parts(name, *args)
    for name, (lf, rf, cf, mf) in PARTS.items():
        p = os.path.join(ART, name + ".webp")
        if not os.path.exists(p):
            continue
        im = Image.open(p).convert("RGBA")
        w, h = im.size
        l, r = round(w * lf), round(w * rf)
        im.crop((0, 0, l, h)).save(os.path.join(ART, name + "-l.webp"), "WEBP", quality=90, method=6)
        im.crop((w - r, 0, w, h)).save(os.path.join(ART, name + "-r.webp"), "WEBP", quality=90, method=6)
        mx = round(w * mf)
        im.crop((mx, 0, mx + 2, h)).save(os.path.join(ART, name + "-m.webp"), "WEBP", lossless=True)
        if cf:
            c = round(w * cf / 2)
            im.crop((w // 2 - c, 0, w // 2 + c, h)).save(os.path.join(ART, name + "-c.webp"), "WEBP", quality=90, method=6)
        print(name, w, h, "caps", l, r, "centre", round(w * cf))


if __name__ == "__main__":
    main()
