"""
Slices the UI / environment / effects sheets in assets/incoming/ (round 2-4 art) into web/assets/art/.

    python tools/slice-ui.py

UI frames are used by web/style.css (CSS border-image); banners, hero cards and the title by the menu and
results screens (banners and hero cards are also listed in manifest.json so JS can resolve them, inlined
in the offline build); ground textures, landmarks and spell effects by web/art.js (listed in manifest.json).
"""
import json
import os

import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "assets", "incoming")
OUT = os.path.join(ROOT, "web", "assets", "art")


def label(mask, f=4):
    """Connected components on a downsampled mask. Returns (labels, [[x0,y0,x1,y1,area,id]]) in blocks."""
    h, w = mask.shape
    m = mask[: h - h % f, : w - w % f].reshape(h // f, f, w // f, f).any(axis=(1, 3))
    lab = np.zeros(m.shape, np.int32)
    comps = []
    for sy, sx in zip(*np.where(m)):
        if lab[sy, sx]:
            continue
        n = len(comps) + 1
        st, ys, xs = [(sy, sx)], [], []
        lab[sy, sx] = n
        while st:
            y, x = st.pop()
            ys.append(y)
            xs.append(x)
            for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                yy, xx = y + dy, x + dx
                if 0 <= yy < m.shape[0] and 0 <= xx < m.shape[1] and m[yy, xx] and not lab[yy, xx]:
                    lab[yy, xx] = n
                    st.append((yy, xx))
        comps.append([min(xs), min(ys), max(xs), max(ys), len(ys), n])
    return lab, comps


def objects(im, expected, thr=200, f=4):
    """Objects of a sheet in reading order: big components, each with the small fragments near it."""
    a = np.array(im)[:, :, 3]
    lab, comps = label(a > thr, f)
    comps.sort(key=lambda c: -c[4])
    big, rest = comps[:expected], comps[expected:]
    groups = [[c] for c in big]
    for c in rest:  # attach fragments (leaves, sparkles) to the nearest object box, drop far ones
        def gap(g):
            b = g[0]
            dx = max(b[0] - c[2], c[0] - b[2], 0)
            dy = max(b[1] - c[3], c[1] - b[3], 0)
            return max(dx, dy)
        g = min(groups, key=gap)
        if gap(g) <= 4:
            g.append(c)
    out = []
    for g in groups:
        ids = [c[5] for c in g]
        own = np.isin(lab, ids)
        x0 = min(c[0] for c in g) * f
        y0 = min(c[1] for c in g) * f
        x1 = (max(c[2] for c in g) + 1) * f
        y1 = (max(c[3] for c in g) + 1) * f
        out.append({"box": (x0, y0, x1, y1), "own": own, "f": f})
    # reading order: rows by vertical centre, then left to right
    out.sort(key=lambda o: (o["box"][1] + o["box"][3]) / 2)
    rows, cur = [], []
    for o in out:
        cy = (o["box"][1] + o["box"][3]) / 2
        if cur and cy - (cur[0]["box"][1] + cur[0]["box"][3]) / 2 > 130:
            rows.append(cur)
            cur = []
        cur.append(o)
    rows.append(cur)
    return [o for r in rows for o in sorted(r, key=lambda o: o["box"][0])]


def cut(im, o, pad=4):
    """Crop one object; pixels belonging to other objects are cleared, faint halo pixels kept."""
    x0, y0, x1, y1 = o["box"]
    f = o["f"]
    own = o["own"]
    d = own.copy()  # dilate two blocks so the anti-aliased edge and soft glow survive
    for _ in range(2):
        e = d.copy()
        e[1:, :] |= d[:-1, :]; e[:-1, :] |= d[1:, :]; e[:, 1:] |= d[:, :-1]; e[:, :-1] |= d[:, 1:]
        d = e
    full = np.zeros((im.height, im.width), bool)
    hh, ww = d.shape[0] * f, d.shape[1] * f
    full[:hh, :ww] = np.repeat(np.repeat(d, f, axis=0), f, axis=1)
    box = (max(0, x0 - pad), max(0, y0 - pad), min(im.width, x1 + pad), min(im.height, y1 + pad))
    arr = np.array(im.crop(box))
    arr[..., 3] = np.where(full[box[1] : box[3], box[0] : box[2]], arr[..., 3], 0)
    # faint haze (alpha < 24) between pieces reads as smudges behind HTML: drop it
    arr[..., 3] = np.where(arr[..., 3] < 24, 0, arr[..., 3])
    return Image.fromarray(arr)


def save(img, key, limit, manifest=None, quality=90, lossless=False):
    s = min(1.0, limit / max(img.size))
    if s < 1:
        img = img.resize((round(img.width * s), round(img.height * s)), Image.LANCZOS)
    fname = key + ".webp"
    if lossless:
        img.save(os.path.join(OUT, fname), "WEBP", lossless=True, method=6)
    else:
        img.save(os.path.join(OUT, fname), "WEBP", quality=quality, method=6)
    if manifest is not None:
        manifest[key] = {"file": fname, "w": img.width, "h": img.height}
    print(f"  {key:22s} {img.width}x{img.height}")
    return img


def sheet(name, names, limit, prefix, thr=200, manifest=None):
    p = os.path.join(SRC, name + ".png")
    if not os.path.exists(p):
        print(f"{name}: missing, skipped")
        return
    im = Image.open(p).convert("RGBA")
    objs = objects(im, len(names), thr)
    print(name)
    for o, n in zip(objs, names):
        save(cut(im, o), prefix + n, limit, manifest)


def rects(name, parts, limit, prefix, manifest=None, thr=90):
    """Sheets whose objects touch: cut fixed rectangles, keep the main body inside each."""
    p = os.path.join(SRC, name + ".png")
    if not os.path.exists(p):
        print(f"{name}: missing, skipped")
        return
    im = Image.open(p).convert("RGBA")
    print(name)
    for n, (x0, y0, x1, y1) in parts.items():
        sub = im.crop((x0, y0, x1, y1))
        lab, comps = label(np.array(sub)[:, :, 3] > thr, 4)
        top = max(c[4] for c in comps)
        keep = [c[5] for c in comps if c[4] >= top * 0.02]
        own = np.isin(lab, keep)
        o = {"box": (0, 0, sub.width, sub.height), "own": own, "f": 4}
        img = cut(sub, o, pad=0)
        bb = img.getchannel("A").getbbox()
        save(img.crop(bb), prefix + n, limit, manifest)


def split_y(name, x0, x1, ylo, yhi):
    """Row with the least ink between two stacked objects."""
    a = np.array(Image.open(os.path.join(SRC, name + ".png")).convert("RGBA"))[:, :, 3]
    s = (a[ylo:yhi, x0:x1] > 60).sum(axis=1)
    return ylo + int(np.argmin(s))


def grid_black(name, names, cols, rows, limit, prefix, manifest):
    """Additive effects on black: keep RGB (drawn with 'lighter'), crop each cell to its lit pixels."""
    p = os.path.join(SRC, name + ".png")
    if not os.path.exists(p):
        print(f"{name}: missing, skipped")
        return
    im = Image.open(p).convert("RGB")
    cw, ch = im.width // cols, im.height // rows
    print(name)
    for i, n in enumerate(names):
        cx, cy = (i % cols) * cw, (i // cols) * ch
        cell = im.crop((cx, cy, cx + cw, cy + ch))
        lum = np.array(cell).max(axis=2)
        ys, xs = np.where(lum > 22)
        bb = (max(0, xs.min() - 4), max(0, ys.min() - 4), min(cw, xs.max() + 5), min(ch, ys.max() + 5))
        save(cell.crop(bb), prefix + n, limit, manifest, quality=86)


def ground(manifest):
    p = os.path.join(SRC, "ground.png")
    if not os.path.exists(p):
        return
    im = Image.open(p).convert("RGB")
    hw, hh = im.width // 2, im.height // 2
    print("ground")
    for i, n in enumerate(["grass", "dirt", "stone", "moss"]):
        x, y = (i % 2) * hw, (i // 2) * hh
        tile = im.crop((x + 2, y + 2, x + hw - 2, y + hh - 2))
        tile = seamless(tile)
        save(tile, "ground-" + n, 512, manifest, quality=84)


def seamless(tile, band=56):
    """Blend each edge with the opposite one so the tile repeats without a visible seam."""
    a = np.array(tile).astype(np.float32)
    h, w, _ = a.shape
    out = a.copy()
    for i in range(band):
        t = 0.5 * (1 - i / band)  # 0.5 at the edge, fading to 0
        out[:, i] = a[:, i] * (1 - t) + a[:, w - 1 - i] * t
        out[:, w - 1 - i] = a[:, w - 1 - i] * (1 - t) + a[:, i] * t
    a = out.copy()
    for i in range(band):
        t = 0.5 * (1 - i / band)
        out[i] = a[i] * (1 - t) + a[h - 1 - i] * t
        out[h - 1 - i] = a[h - 1 - i] * (1 - t) + a[i] * t
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8))


def main():
    mpath = os.path.join(OUT, "manifest.json")
    manifest = json.load(open(mpath))
    ui = {}
    sheet("ui-kit", ["stone", "stoneSm", "plaque", "pillGold", "pillStone", "pillViolet", "bar", "gemRing", "flag"], 560, "ui-", manifest=ui)
    sheet("menu-kit", ["window", "panel", "card", "medal", "btnGold", "btnTeal", "btnViolet", "btnPressed",
                       "tabs", "toggleOff", "toggleOn", "slider", "round", "tag"], 560, "ui-", manifest=ui)
    sheet("hud-kit", ["playerCard", "hpBar", "timer", "objective", "slot", "slotUlt", "flask", "flaskSel",
                      "minimap", "list", "ribbon", "iconBtn"], 560, "ui-", manifest=ui)
    ys = split_y("banners", 768, 1520, 380, 640)
    rects("banners", {"victory": (0, 0, 762, 506), "escaped": (762, 0, 1536, ys), "defeated": (0, 506, 762, 1024),
                      "slain": (762, ys, 1536, 1024)}, 620, "ban-", manifest=manifest)
    sheet("hero-cards", ["ember", "frost", "bramble", "vesper", "sol"], 520, "card-", manifest=manifest)
    p = os.path.join(SRC, "title.png")
    if os.path.exists(p):
        t = Image.open(p).convert("RGBA")
        print("title")
        save(t.crop(t.getchannel("A").point(lambda v: 255 if v > 30 else 0).getbbox()), "ui-title", 900, ui)
    rects("landmarks", {"circle": (0, 120, 836, 1024), "bridge": (780, 20, 1536, 312), "bridgeSm": (940, 306, 1340, 560),
                        "wall": (790, 560, 1196, 776), "wallCorner": (1196, 540, 1536, 780), "log": (820, 770, 1450, 1010)},
          720, "lm-", manifest=manifest)
    grid_black("vfx", ["fireball", "iceShard", "venomBolt", "arcaneOrb", "lance", "voidOrb", "explosion", "frostBurst",
                       "splash", "vortex", "starburst", "portalRing"], 4, 3, 256, "fx-", manifest)
    ground(manifest)
    json.dump(manifest, open(mpath, "w"), indent=1)
    with open(os.path.join(OUT, "manifest.js"), "w") as f:
        f.write("// generated by tools/slice-art.py + tools/slice-ui.py\nwindow.ART_MANIFEST = " + json.dumps(manifest) + ";\n")
    with open(os.path.join(OUT, "ui.json"), "w") as f:
        json.dump(ui, f, indent=1)
    total = sum(os.path.getsize(os.path.join(OUT, x)) for x in os.listdir(OUT))
    print(f"{len(manifest)} canvas assets + {len(ui)} UI pieces, {total / 1024:.0f} KiB in web/assets/art")


if __name__ == "__main__":
    main()
