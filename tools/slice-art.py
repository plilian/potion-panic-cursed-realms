"""
Slices the painted art sheets in assets/incoming/ into individual game sprites.

    python tools/slice-art.py

Each sheet is a grid of separate objects on a transparent background. Rows and columns are found from
gaps in the alpha mask; small detached fragments (floating pebbles, drips, sparkles) are merged into their
nearest object until each row has the expected number of items. Output: web/assets/art/*.webp plus
web/assets/art/manifest.json ({name: {file, w, h}}) used by web/art.js.
"""
import json
import os

import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "assets", "incoming")
OUT = os.path.join(ROOT, "web", "assets", "art")

SHEETS = {
    "props": {
        "rows": [
            ["pine", "oak", "deadTree", "berryBush"],
            ["glowMushroom", "mushrooms", "ferns", "herb"],
            ["rockSmall", "boulder", "crystalBlue", "crystalViolet"],
            ["columnBroken", "pillar", "runestone", "barrel"],
        ],
        "max": 384,
    },
    "interactables": {
        "rows": [["chest", "chestOpen", "cauldron"], ["portal", "moonwell", "shrine"]],
        "max": 384,
    },
    "monsters": {
        "rows": [["slime", "imp", "golem"], ["eliteGolem", "eliteImp", "boss"]],
        "max": 448,
        "maxOverride": {"boss": 640},
    },
    "heroes": {
        "rows": [["ember", "frost", "bramble", "vesper", "sol"]],
        "max": 400,
        "prefix": "hero-",
        "optional": True,
    },
    "icons": {
        "rows": [
            ["fireball", "flameBurst", "meteor", "iceShard", "frostNova", "blizzard"],
            ["venomSeed", "thornTrap", "overgrowth", "arcaneBolt", "blink", "voidRift"],
            ["lightLance", "radiantShield", "sunburst", "potion", "essence", "herbs"],
            ["flaskEmber", "flaskFrost", "flaskVenom", "flaskArcane", "chest", "dash"],
        ],
        "max": 160,
        "prefix": "icon-",
        "alpha": 200,  # the icon sheet has soft white halos between frames: segment on solid pixels only
    },
    # profile art (optional: until these sheets exist the profile uses stand-in icons)
    "achievements": {
        "rows": [
            ["firstEscape", "champion", "wardbreaker", "wardenfall", "critical"],
            ["hoarder", "rich", "untouched", "allfive", "veteran"],
        ],
        "max": 200,
        "prefix": "ach-",
        "optional": True,
    },
    "ranks": {
        "rows": [
            ["rank-apprentice", "rank-adept", "rank-hexcaster", "rank-archmage", "rank-grandAlchemist"],
            ["icon-xp", "icon-trophy", "icon-defeat", "icon-wallet", "icon-portal"],
        ],
        "max": 220,
        "optional": True,
    },
}


def find_sheet(name):
    for ext in (".png", ".webp", ".jpg", ".jpeg"):
        f = os.path.join(SRC, name + ext)
        if os.path.exists(f):
            return f
    return None


def key_white(im):
    """Sheets delivered on a white/near-white background: flood-fill the background from the borders
    and feather the edge, so white highlights inside the art are kept."""
    arr = np.array(im.convert("RGBA")).astype(np.int32)
    rgb = arr[..., :3]
    light = rgb.min(axis=2)
    spread = rgb.max(axis=2) - light
    bgish = (light > 228) & (spread < 26)
    h, w = bgish.shape
    seen = np.zeros((h, w), bool)
    stack = [(y, x) for x in range(w) for y in (0, h - 1) if bgish[y, x]] + [(y, x) for y in range(h) for x in (0, w - 1) if bgish[y, x]]
    for y, x in stack:
        seen[y, x] = True
    while stack:
        y, x = stack.pop()
        for y2, x2 in ((y + 1, x), (y - 1, x), (y, x + 1), (y, x - 1)):
            if 0 <= y2 < h and 0 <= x2 < w and bgish[y2, x2] and not seen[y2, x2]:
                seen[y2, x2] = True
                stack.append((y2, x2))
    alpha = np.where(seen, 0, 255)
    # feather: light pixels touching the background become partly transparent
    edge = np.zeros_like(seen)
    edge[1:, :] |= seen[:-1, :]; edge[:-1, :] |= seen[1:, :]; edge[:, 1:] |= seen[:, :-1]; edge[:, :-1] |= seen[:, 1:]
    edge &= ~seen
    soft = np.clip((255 - light) * 255 // 60, 60, 255)
    alpha = np.where(edge, np.minimum(alpha, soft), alpha)
    arr[..., 3] = np.minimum(arr[..., 3], alpha)
    return Image.fromarray(arr.astype(np.uint8))


def segments(occ, expected, min_gap=2):
    """Runs of occupied indices; merge the closest neighbours until `expected` runs remain."""
    runs, start, gap = [], None, 0
    for i, v in enumerate(occ):
        if v:
            if start is None:
                start = i
            gap = 0
            end = i
        elif start is not None:
            gap += 1
            if gap >= min_gap:
                runs.append([start, end])
                start = None
    if start is not None:
        runs.append([start, end])
    while len(runs) > expected:
        gaps = [runs[i + 1][0] - runs[i][1] for i in range(len(runs) - 1)]
        # prefer merging tiny fragments: weight the gap by the size of the smaller neighbour
        scores = [g * min(runs[i][1] - runs[i][0], runs[i + 1][1] - runs[i + 1][0]) ** 0.5 for i, g in enumerate(gaps)]
        i = int(np.argmin(scores))
        runs[i] = [runs[i][0], runs[i + 1][1]]
        del runs[i + 1]
    if len(runs) != expected:
        raise SystemExit(f"expected {expected} segments, found {len(runs)}")
    return runs


def components(mask, expected, f=4):
    """Connected components on a downsampled mask; tiny fragments merge into the nearest big component.
    Returns pixel boxes (x0, y0, x1, y1) sorted left to right."""
    h, w = mask.shape
    small = mask[: h - h % f, : w - w % f].reshape(h // f, f, w // f, f).any(axis=(1, 3))
    lab = np.zeros(small.shape, dtype=np.int32)
    comps = []
    for sy, sx in zip(*np.where(small)):
        if lab[sy, sx]:
            continue
        n = len(comps) + 1
        stack, pts = [(sy, sx)], []
        lab[sy, sx] = n
        while stack:
            y, x = stack.pop()
            pts.append((y, x))
            for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                yy, xx = y + dy, x + dx
                if 0 <= yy < small.shape[0] and 0 <= xx < small.shape[1] and small[yy, xx] and not lab[yy, xx]:
                    lab[yy, xx] = n
                    stack.append((yy, xx))
        ys = [q[0] for q in pts]
        xs = [q[1] for q in pts]
        comps.append([min(xs), min(ys), max(xs), max(ys), len(pts), {n}])
    comps.sort(key=lambda c: -c[4])
    big, small_c = comps[:expected], comps[expected:]
    if len(big) < expected:
        raise SystemExit(f"expected {expected} objects, found {len(big)}")
    big_pts = [np.argwhere(np.isin(lab, list(b[5]))) for b in big]
    for c in small_c:  # merge fragments into the nearest big component (distance between actual blocks)
        fp = np.argwhere(np.isin(lab, list(c[5])))
        def dist(b):
            bp = big_pts[big.index(b)]
            d = ((bp[:, None, :] - fp[None, ::max(1, len(fp) // 40), :]) ** 2).sum(axis=2)
            return int(d.min())
        b = min(big, key=dist)
        if c[4] < 60 and dist(b) > 16:  # small stray wisp far from everything: drop it
            lab[lab == next(iter(c[5]))] = 0
            continue
        b[0], b[1], b[2], b[3] = min(b[0], c[0]), min(b[1], c[1]), max(b[2], c[2]), max(b[3], c[3])
        b[5] |= c[5]
    big.sort(key=lambda c: c[0])
    # per-object pixel mask: own blocks (dilated one block) minus every other object's blocks
    masks = []
    for c in big:
        own = np.isin(lab, list(c[5]))
        other = (lab > 0) & ~own
        d = own.copy()
        d[1:, :] |= own[:-1, :]; d[:-1, :] |= own[1:, :]; d[:, 1:] |= own[:, :-1]; d[:, :-1] |= own[:, 1:]
        m = d & ~other
        full = np.zeros((h, w), bool)
        full[: h - h % f, : w - w % f] = np.repeat(np.repeat(m, f, axis=0), f, axis=1)
        masks.append(full)
    return [(c[0] * f, c[1] * f, c[2] * f + f - 1, c[3] * f + f - 1) for c in big], masks


def boss_variants(manifest):
    """The boss sheet has the ward sigils painted in. Clean the neighbour's wing sliver, then derive
    'bossBroken' (ward shattered): the four sigil discs and the ring line are erased."""
    path = os.path.join(OUT, "boss.webp")
    arr = np.array(Image.open(path).convert("RGBA")).astype(np.int32)
    h, w = arr.shape[:2]
    sx, sy = w / 604.0, h / 624.0  # geometry measured on the 604x624 crop
    arr[: int(440 * sy), : int(16 * sx), 3] = 0  # wing sliver of the Hexwing Matriarch
    Image.fromarray(arr.astype(np.uint8)).save(path, "WEBP", quality=90, method=6)
    yy, xx = np.mgrid[0:h, 0:w]
    # the four ward sigils as separate sprites, so the game can orbit and shatter them
    for name, (cx, cy) in (("sigilStar", (148, 163)), ("sigilFlame", (241, 58)), ("sigilFrost", (460, 58)), ("sigilLeaf", (545, 165))):
        r = 47 * sx
        x0, y0 = int(max(0, cx * sx - r)), int(max(0, cy * sy - r))
        x1, y1 = int(min(w, cx * sx + r)), int(min(h, cy * sy + r))
        sub = arr[y0:y1, x0:x1].copy()
        d = np.hypot(xx[y0:y1, x0:x1] - cx * sx, yy[y0:y1, x0:x1] - cy * sy)
        sub[..., 3] = (sub[..., 3] * np.clip((r - d) / (4 * sx), 0, 1)).astype(np.int32)
        im = Image.fromarray(sub.astype(np.uint8))
        im.save(os.path.join(OUT, name + ".webp"), "WEBP", quality=92, method=6)
        manifest[name] = {"file": name + ".webp", "w": im.width, "h": im.height}
    erase = np.zeros((h, w), bool)
    for cx, cy, rr in ((148, 163, 74), (241, 58, 50), (460, 58, 50), (545, 165, 74)):
        erase |= np.hypot(xx - cx * sx, yy - cy * sy) < rr * sx
    d = np.hypot(xx - 346 * sx, yy - 245 * sy)
    erase |= (np.abs(d - 215 * sx) < 14 * sx) & (yy < 300 * sy)
    keep = (arr[..., 3] > 30) & ~erase
    # keep only the boss's own body: drop every fragment not connected to the largest blob
    f = 2
    hh, ww = h // f * f, w // f * f
    small = keep[:hh, :ww].reshape(hh // f, f, ww // f, f).any(axis=(1, 3))
    lab = np.zeros(small.shape, np.int32)
    sizes = [0]
    for y0, x0 in zip(*np.where(small)):
        if lab[y0, x0]:
            continue
        n = len(sizes)
        stack, cnt = [(y0, x0)], 0
        lab[y0, x0] = n
        while stack:
            y, x = stack.pop()
            cnt += 1
            for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (-1, -1), (1, -1), (-1, 1)):
                y2, x2 = y + dy, x + dx
                if 0 <= y2 < small.shape[0] and 0 <= x2 < small.shape[1] and small[y2, x2] and not lab[y2, x2]:
                    lab[y2, x2] = n
                    stack.append((y2, x2))
        sizes.append(cnt)
    main_id = int(np.argmax(sizes))
    body = np.zeros((h, w), bool)
    body[:hh, :ww] = np.repeat(np.repeat(lab == main_id, f, axis=0), f, axis=1)
    erase |= ~body
    out = arr.copy()
    out[..., 3][erase] = 0
    Image.fromarray(out.astype(np.uint8)).save(os.path.join(OUT, "bossBroken.webp"), "WEBP", quality=90, method=6)
    manifest["bossBroken"] = dict(manifest["boss"], file="bossBroken.webp")


def main():
    import sys
    os.makedirs(OUT, exist_ok=True)
    only = set(sys.argv[1:])
    mpath = os.path.join(OUT, "manifest.json")
    manifest = json.load(open(mpath)) if only and os.path.exists(mpath) else {}
    if not only and os.path.exists(mpath):
        # the wizard animation atlases come from tools/slice-heroes.py: keep them on a full rebuild
        manifest.update({k: v for k, v in json.load(open(mpath)).items() if k.startswith(("heroAnim-", "mon-", "flask-"))})
    for sheet, spec in SHEETS.items():
        if only and sheet not in only:
            continue
        f = find_sheet(sheet)
        if f is None:
            if spec.get("optional"):
                print(f"{sheet}: not in assets/incoming, skipped (the game keeps its drawn version)")
                continue
            raise SystemExit(f"missing assets/incoming/{sheet}.webp/png")
        im = Image.open(f).convert("RGBA")
        if np.array(im)[:, :, 3].min() == 255:
            im = key_white(im)
        a = np.array(im)[:, :, 3]
        mask = a > spec.get("alpha", 100)
        row_bands = segments(mask.sum(axis=1) > 2, len(spec["rows"]), min_gap=4)
        for (y0, y1), names in zip(row_bands, spec["rows"]):
            band = mask[y0 : y1 + 1]
            boxes, masks = components(band, len(names))
            for (cx0, cy0, cx1, cy1), own, name in zip(boxes, masks, names):
                bx0, bx1, by0, by1 = cx0, cx1, y0 + cy0, y0 + cy1
                pad = 6
                box = (max(0, bx0 - pad), max(0, by0 - pad), min(im.width, bx1 + pad + 1), min(im.height, by1 + pad + 1))
                crop = im.crop(box)
                # clear pixels that belong to neighbouring objects (their glow, staffs, wings)
                cm = np.zeros((im.height, im.width), bool)
                cm[y0 : y1 + 1] = own
                arr = np.array(crop)
                arr[..., 3] = np.where(cm[box[1] : box[3], box[0] : box[2]], arr[..., 3], 0)
                crop = Image.fromarray(arr)
                if sheet == "icons":
                    # drop the faint white halo around the frame
                    arr = np.array(crop)
                    arr[:, :, 3] = np.where(arr[:, :, 3] < 200, 0, arr[:, :, 3])
                    crop = Image.fromarray(arr)
                limit = spec.get("maxOverride", {}).get(name, spec["max"])
                scale = min(1.0, limit / max(crop.size))
                if scale < 1:
                    crop = crop.resize((round(crop.width * scale), round(crop.height * scale)), Image.LANCZOS)
                key = spec.get("prefix", "") + name
                fname = key + ".webp"
                crop.save(os.path.join(OUT, fname), "WEBP", quality=90, method=6)
                manifest[key] = {"file": fname, "w": crop.width, "h": crop.height}
                print(f"{sheet:14s} {key:18s} {crop.width}x{crop.height}  (from {box})")

    if not only or "monsters" in only:
        boss_variants(manifest)

    # key art (menu background) and logo / favicon
    Image.open(find_sheet("keyart")).convert("RGB").save(os.path.join(OUT, "keyart.webp"), "WEBP", quality=84, method=6)
    logo = Image.open(find_sheet("logo")).convert("RGBA")
    bbox = logo.getchannel("A").point(lambda v: 255 if v > 40 else 0).getbbox()
    logo = logo.crop(bbox)
    logo.resize((256, 256), Image.LANCZOS).save(os.path.join(OUT, "logo.webp"), "WEBP", quality=92, method=6)
    logo.resize((64, 64), Image.LANCZOS).save(os.path.join(ROOT, "web", "favicon.png"))
    manifest["keyart"] = {"file": "keyart.webp", "w": 1536, "h": 1024}
    manifest["logo"] = {"file": "logo.webp", "w": 256, "h": 256}
    with open(os.path.join(OUT, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=1)
    with open(os.path.join(OUT, "manifest.js"), "w") as f:
        f.write("// generated by tools/slice-art.py\nwindow.ART_MANIFEST = " + json.dumps(manifest) + ";\n")
    total = sum(os.path.getsize(os.path.join(OUT, f)) for f in os.listdir(OUT))
    print(f"{len(manifest)} assets, {total / 1024:.0f} KiB")


if __name__ == "__main__":
    main()
