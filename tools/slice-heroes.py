"""
Cuts the wizard animation art in assets/incoming/ into one sprite atlas per wizard.

    python tools/slice-heroes.py

Inputs (all five wizards share the same layout):
  heroact-<key>.webp   4 x 3 action poses, facing right:
                       idle, step A, step B, dash / cast, ultimate, ability, hurt / item, channel, victory, down
  heroturn-<key>.webp  2 x 2 turnaround: front, right, back, left
  herowalk-<key>.webp  5 x 2 walking: S, SE, E, NE, N, NW, W, SW, and two more S strides

Every frame is scaled so all wizards have the same body height, anchored at the feet and packed into a
fixed cell, so the game can draw any pose of any wizard the same way. Output: web/assets/art/heroAnim-<key>.webp
plus a "heroAnim-<key>" entry in the art manifest with the cell size, the feet anchor and the frame names.
"""
import json
import os
from collections import deque

import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "assets", "incoming")
OUT = os.path.join(ROOT, "web", "assets", "art")
HEROES = ["ember", "frost", "bramble", "vesper", "sol"]
ACT = ["idle", "stepA", "stepB", "dash", "cast", "ult", "ability", "hurt", "item", "channel", "victory", "down"]
# herowalk-<key>.webp, 5 x 2: a walking pose for each direction, then two more strides toward the camera
WALK = ["wS", "wSE", "wE", "wNE", "wN", "wNW", "wW", "wSW", "wS2", "wS3"]
BODY = 236  # px height of a standing wizard in the atlas (the game draws 92 world units at 2.5 px per unit)
COLS = 5


def clean(im):
    """RGBA with a real transparent background. Most sheets already have one; a sheet on a hazy white
    background keeps its solid pixels and turns the haze transparent, keeping coloured glow as partial alpha."""
    a = np.asarray(im.convert("RGBA")).astype(float)
    al = a[..., 3]
    if (al < 20).mean() > 0.3:
        return im.convert("RGBA")
    rgb = a[..., :3] * (al[..., None] / 255) + 255 * (1 - al[..., None] / 255)
    e = 255 - rgb.min(2)
    solid = al >= 248
    alpha = np.where(solid, 1.0, np.clip((e - 22) / 90, 0, 1))
    A = np.maximum(alpha, 1e-3)[..., None]
    col = np.where(solid[..., None], rgb, np.clip((rgb - 255 * (1 - A)) / A, 0, 255))
    return Image.fromarray(np.dstack([col, alpha * 255]).astype(np.uint8), "RGBA")


def components(mask):
    """4-connected components of a boolean mask (on a half-size grid, fast enough in pure Python)."""
    small = mask[::2, ::2]
    H, W = small.shape
    lab = np.zeros((H, W), np.int32)
    comps = []
    n = 0
    for y0, x0 in zip(*np.nonzero(small)):
        if lab[y0, x0]:
            continue
        n += 1
        q = deque([(y0, x0)])
        lab[y0, x0] = n
        ys, xs = [], []
        while q:
            y, x = q.popleft()
            ys.append(y); xs.append(x)
            for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                yy, xx = y + dy, x + dx
                if 0 <= yy < H and 0 <= xx < W and small[yy, xx] and not lab[yy, xx]:
                    lab[yy, xx] = n
                    q.append((yy, xx))
        comps.append({"id": n, "size": len(ys), "box": (min(xs) * 2, min(ys) * 2, max(xs) * 2 + 2, max(ys) * 2 + 2)})
    return lab, comps


def cut(cell):
    """The pose in one grid cell: drop pieces of neighbouring poses that reach in across the cell edge."""
    a = np.asarray(cell)
    lab, comps = components(a[..., 3] > 24)
    if not comps:
        return None
    main = max(comps, key=lambda c: c["size"])
    W, H = cell.size
    keep = np.zeros(lab.shape, bool)
    mx0, my0, mx1, my1 = main["box"]
    edge = 0.06 * min(W, H)
    for c in comps:
        x0, y0, x1, y1 = c["box"]
        near_edge = x0 <= edge or y0 <= edge or x1 >= W - edge or y1 >= H - edge
        below_feet = y0 > my1 - 4  # nothing of a pose hangs below its own feet
        if c is main or not (near_edge or below_feet):
            keep |= lab == c["id"]
    full = np.kron(keep, np.ones((2, 2), bool))[:H, :W]
    out = a.copy()
    out[..., 3] = np.where(full, out[..., 3], 0)
    im = Image.fromarray(out, "RGBA")
    return im.crop(im.getbbox())


def body_metrics(im):
    """Height of the solid body, and the feet point (bottom of the solid body, centred on the legs)."""
    a = np.asarray(im)[..., 3] > 200
    ys, xs = np.nonzero(a)
    top, bot = ys.min(), ys.max()
    band = ys >= bot - (bot - top) * 0.12
    return bot - top + 1, float(np.median(xs[band])), float(bot + 1)


def grid(path, cols, rows):
    im = clean(Image.open(path))
    W, H = im.size
    return [cut(im.crop((c * W // cols, r * H // rows, (c + 1) * W // cols, (r + 1) * H // rows))) for r in range(rows) for c in range(cols)]


def main():
    frames = {}
    for key in HEROES:
        act = grid(os.path.join(SRC, f"heroact-{key}.webp"), 4, 3)
        turn = grid(os.path.join(SRC, f"heroturn-{key}.webp"), 2, 2)
        walk = grid(os.path.join(SRC, f"herowalk-{key}.webp"), 5, 2)
        s_act = BODY / body_metrics(act[0])[0]
        s_turn = BODY / body_metrics(turn[0])[0]  # the front view matches the idle pose in height
        # the walk sheets draw the wizards slimmer, so matching heights made them look smaller: match the
        # painted area of the walking-toward-you frame to the idle pose instead (capped so heads stay sane)
        area = lambda im: float((np.asarray(im)[..., 3] > 200).sum())
        s_walk = min(s_act * (area(act[0]) / area(walk[0])) ** 0.5, BODY * 1.14 / body_metrics(walk[0])[0])
        out = []
        for name, im, s in [*((n, act[i], s_act) for i, n in enumerate(ACT)), ("back", turn[2], s_turn), ("front", turn[0], s_turn), ("sideR", turn[1], s_turn), ("sideL", turn[3], s_turn),
                            *((n, walk[i], s_walk) for i, n in enumerate(WALK))]:
            _, fx, fy = body_metrics(im)
            sc = im.resize((max(1, round(im.width * s)), max(1, round(im.height * s))), Image.LANCZOS)
            out.append((name, sc, fx * s, fy * s))
        frames[key] = out
    # one cell size for everyone: room for the widest effect left/right of the feet and the tallest above them
    L = max(ax for fs in frames.values() for _, _, ax, _ in fs)
    R = max(im.width - ax for fs in frames.values() for _, im, ax, _ in fs)
    U = max(ay for fs in frames.values() for _, _, _, ay in fs)
    D = max(im.height - ay for fs in frames.values() for _, im, _, ay in fs)
    cw, ch = int(np.ceil(L + R)) + 4, int(np.ceil(U + D)) + 4
    ax, ay = int(np.ceil(L)) + 2, int(np.ceil(U)) + 2
    mpath = os.path.join(OUT, "manifest.json")
    manifest = json.load(open(mpath))
    names = [n for n, _, _, _ in frames[HEROES[0]]]
    rows = (len(names) + COLS - 1) // COLS
    for key, fs in frames.items():
        atlas = Image.new("RGBA", (cw * COLS, ch * rows), (0, 0, 0, 0))
        for i, (name, im, fx, fy) in enumerate(fs):
            cx, cy = (i % COLS) * cw, (i // COLS) * ch
            atlas.alpha_composite(im, (round(cx + ax - fx), round(cy + ay - fy)))
        fname = f"heroAnim-{key}.webp"
        atlas.save(os.path.join(OUT, fname), "WEBP", quality=88, method=6)
        manifest[f"heroAnim-{key}"] = {"file": fname, "w": atlas.width, "h": atlas.height, "cw": cw, "ch": ch, "ax": ax, "ay": ay, "cols": COLS, "body": BODY, "frames": names}
        print(f"{fname}: {atlas.width}x{atlas.height}, {os.path.getsize(os.path.join(OUT, fname)) // 1024} KiB")
    with open(mpath, "w") as f:
        json.dump(manifest, f, indent=1)
    with open(os.path.join(OUT, "manifest.js"), "w") as f:
        f.write("// generated by tools/slice-art.py\nwindow.ART_MANIFEST = " + json.dumps(manifest) + ";\n")
    print(f"cell {cw}x{ch}, feet at ({ax}, {ay})")


if __name__ == "__main__":
    main()
