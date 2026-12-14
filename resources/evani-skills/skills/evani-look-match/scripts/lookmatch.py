#!/usr/bin/env python3
"""lookmatch.py - measurable look-match checks for Evani.dev game assets.

Part of the optional evani-look-match skill. Compares a render of a model
against a reference image (or a whole folder of matching views) and prints:

  * silhouette overlap (IoU) and bounding-box position/size drift
  * SSIM (structural similarity, 7x7 uniform window, background neutralised)
  * dominant-colour palette distance (CIE Lab, delta-E 76) and, optionally,
    how much of the render sits outside the game's style-sheet palette
  * brightness (HSV value) and saturation histogram distance + mean drift
  * a side-by-side contact sheet PNG: reference | render | difference | outline overlay

Python standard library only (no numpy, no Pillow), so it runs in any Python 3
including the one bundled with Blender. It reads and writes PNG only (Blender's
default render format). Pictures are shrunk to --size (default 256 px on the
long side) before measuring, which keeps it quick and ignores pixel noise.

These numbers find the failing dimension to fix. They never pass an asset on
their own: the owner's review is the final gate.

Usage:
  python -I lookmatch.py compare REF.png RENDER.png [--sheet sheet.png] [--palette "#aabbcc,#112233"]
  python -I lookmatch.py compare REF_DIR RENDER_DIR [--sheet OUT_DIR]   # pairs files with the same name
  python -I lookmatch.py palette IMAGE.png [--k 6] [--palette "#aabbcc,..."]
  python -I lookmatch.py selftest
"""

import argparse
import json
import math
import os
import struct
import sys
import tempfile
import zlib

# --------------------------------------------------------------------------
# PNG reading and writing (standard library only)
# --------------------------------------------------------------------------


class Img:
    """An image as a flat list of (r, g, b, a) tuples, 0-255 each."""

    def __init__(self, w, h, px):
        self.w, self.h, self.px = w, h, px

    def has_alpha(self):
        return any(p[3] < 255 for p in self.px)


def _paeth(a, b, c):
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    return b if pb <= pc else c


def read_png(path):
    with open(path, "rb") as f:
        data = f.read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise SystemExit("%s: not a PNG file (save renders and references as PNG)" % path)
    pos, idat, plte, trns, hdr = 8, [], None, None, None
    while pos < len(data):
        (ln,) = struct.unpack(">I", data[pos : pos + 4])
        typ, body = data[pos + 4 : pos + 8], data[pos + 8 : pos + 8 + ln]
        pos += 12 + ln
        if typ == b"IHDR":
            hdr = struct.unpack(">IIBBBBB", body)
        elif typ == b"PLTE":
            plte = body
        elif typ == b"tRNS":
            trns = body
        elif typ == b"IDAT":
            idat.append(body)
        elif typ == b"IEND":
            break
    if hdr is None:
        raise SystemExit("%s: broken PNG (no header)" % path)
    w, h, depth, ctype, _, _, interlace = hdr
    if interlace:
        raise SystemExit("%s: interlaced PNG is not supported; re-save without interlacing" % path)
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}.get(ctype)
    if channels is None or depth not in (8, 16) or (ctype == 3 and depth != 8):
        raise SystemExit("%s: unsupported PNG (colour type %d, %d-bit); save 8-bit RGB or RGBA" % (path, ctype, depth))
    step = depth // 8
    bpp = channels * step
    stride = w * bpp
    raw = zlib.decompress(b"".join(idat))
    rows, prev, p = [], bytearray(stride), 0
    for _ in range(h):
        ft = raw[p]
        line = bytearray(raw[p + 1 : p + 1 + stride])
        p += 1 + stride
        if ft == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 255
        elif ft == 2:
            line = bytearray((a + b) & 255 for a, b in zip(line, prev))
        elif ft == 3:
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((left + prev[i]) >> 1)) & 255
        elif ft == 4:
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                ul = prev[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + _paeth(left, prev[i], ul)) & 255
        rows.append(line)
        prev = line
    px = []
    for line in rows:
        for x in range(w):
            o = x * bpp
            if ctype == 6:
                px.append((line[o], line[o + step], line[o + 2 * step], line[o + 3 * step]))
            elif ctype == 2:
                px.append((line[o], line[o + step], line[o + 2 * step], 255))
            elif ctype == 0:
                g = line[o]
                px.append((g, g, g, 255))
            elif ctype == 4:
                g = line[o]
                px.append((g, g, g, line[o + step]))
            else:  # palette
                i = line[o]
                c = plte[3 * i : 3 * i + 3]
                a = trns[i] if trns and i < len(trns) else 255
                px.append((c[0], c[1], c[2], a))
    return Img(w, h, px)


def write_png(path, w, h, rgb_px):
    """rgb_px: flat list of (r, g, b). Writes an 8-bit RGB PNG."""
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        for r, g, b in rgb_px[y * w : (y + 1) * w]:
            raw += bytes((r, g, b))

    def chunk(typ, body):
        c = struct.pack(">I", len(body)) + typ + body
        return c + struct.pack(">I", zlib.crc32(typ + body) & 0xFFFFFFFF)

    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n")
        f.write(chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)))
        f.write(chunk(b"IDAT", zlib.compress(bytes(raw), 6)))
        f.write(chunk(b"IEND", b""))


# --------------------------------------------------------------------------
# Image helpers
# --------------------------------------------------------------------------


def fit_size(w, h, size):
    s = min(1.0, float(size) / max(w, h))
    return max(1, round(w * s)), max(1, round(h * s))


def resize(img, tw, th):
    """Area-average resize (alpha-weighted colour)."""
    if (tw, th) == (img.w, img.h):
        return img
    out = []
    for ty in range(th):
        y0 = ty * img.h // th
        y1 = max(y0 + 1, (ty + 1) * img.h // th)
        for tx in range(tw):
            x0 = tx * img.w // tw
            x1 = max(x0 + 1, (tx + 1) * img.w // tw)
            sr = sg = sb = sa = n = 0
            for y in range(y0, y1):
                base = y * img.w
                for x in range(x0, x1):
                    r, g, b, a = img.px[base + x]
                    sr += r * a
                    sg += g * a
                    sb += b * a
                    sa += a
                    n += 1
            if sa == 0:
                out.append((0, 0, 0, 0))
            else:
                out.append((round(sr / sa), round(sg / sa), round(sb / sa), round(sa / n)))
    return Img(tw, th, out)


def parse_hex(s):
    s = s.strip().lstrip("#")
    if len(s) != 6:
        raise SystemExit("bad colour %r (use #rrggbb)" % s)
    return tuple(int(s[i : i + 2], 16) for i in (0, 2, 4))


def parse_palette(s):
    return [parse_hex(p) for p in s.split(",") if p.strip()]


def estimate_bg(img):
    """Most common (coarsely quantised) colour on the image border."""
    counts = {}
    w, h = img.w, img.h
    border = [img.px[x] for x in range(w)] + [img.px[(h - 1) * w + x] for x in range(w)]
    border += [img.px[y * w] for y in range(h)] + [img.px[y * w + w - 1] for y in range(h)]
    for r, g, b, _ in border:
        k = (r >> 3, g >> 3, b >> 3)
        e = counts.setdefault(k, [0, 0, 0, 0])
        e[0] += 1
        e[1] += r
        e[2] += g
        e[3] += b
    n, sr, sg, sb = max(counts.values())
    return (round(sr / n), round(sg / n), round(sb / n))


def silhouette(img, bg_override=None, tol=28.0):
    """Returns (mask list of bool, background colour used or 'alpha')."""
    if img.has_alpha() and bg_override is None:
        return [p[3] > 127 for p in img.px], "alpha"
    bg = bg_override or estimate_bg(img)
    t2 = tol * tol
    out = []
    for r, g, b, a in img.px:
        # a transparent pixel counts as background even when a colour is given
        d2 = (r - bg[0]) ** 2 + (g - bg[1]) ** 2 + (b - bg[2]) ** 2
        out.append(a > 127 and d2 > t2)
    return out, bg


def flatten_rgb(img, mask, neutral=(128, 128, 128), keep_bg=False):
    """Opaque RGB list. Outside the silhouette becomes a neutral grey unless keep_bg."""
    out = []
    for p, m in zip(img.px, mask):
        if keep_bg:
            a = p[3] / 255.0
            out.append(tuple(round(c * a + 255 * (1 - a)) for c in p[:3]))
        else:
            out.append(p[:3] if m else neutral)
    return out


# --------------------------------------------------------------------------
# Colour maths
# --------------------------------------------------------------------------


def _lin(c):
    c /= 255.0
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def rgb2lab(rgb):
    r, g, b = (_lin(c) for c in rgb)
    x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
    y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b
    z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883

    def f(t):
        return t ** (1 / 3.0) if t > 0.008856 else 7.787 * t + 16 / 116.0

    fx, fy, fz = f(x), f(y), f(z)
    return (116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz))


def delta_e(a, b):
    return math.sqrt(sum((p - q) ** 2 for p, q in zip(a, b)))


def dominant_colours(rgb_px, k=6, merge=12.0):
    """Top k colours as [(rgb, share)], largest first. Popularity buckets merged by delta-E."""
    if not rgb_px:
        return []
    buckets = {}
    for r, g, b in rgb_px:
        key = (r >> 4, g >> 4, b >> 4)
        e = buckets.get(key)
        if e is None:
            buckets[key] = [1, r, g, b]
        else:
            e[0] += 1
            e[1] += r
            e[2] += g
            e[3] += b
    chosen = []  # [count, sr, sg, sb, lab]
    for n, sr, sg, sb in sorted(buckets.values(), reverse=True):
        lab = rgb2lab((sr / n, sg / n, sb / n))
        for c in chosen:
            if delta_e(c[4], lab) < merge:
                c[0] += n
                c[1] += sr
                c[2] += sg
                c[3] += sb
                break
        else:
            chosen.append([n, sr, sg, sb, lab])
    chosen.sort(key=lambda c: -c[0])
    total = float(len(rgb_px))
    return [((round(c[1] / c[0]), round(c[2] / c[0]), round(c[3] / c[0])), c[0] / total) for c in chosen[:k]]


def palette_distance(pa, pb):
    """Share-weighted mean delta-E from each colour to the nearest in the other palette, both ways, averaged."""
    if not pa or not pb:
        return float("nan")
    la = [(rgb2lab(c), s) for c, s in pa]
    lb = [(rgb2lab(c), s) for c, s in pb]

    def one(p, q):
        tot = sum(s for _, s in p)
        return sum(s * min(delta_e(c, d) for d, _ in q) for c, s in p) / tot

    return (one(la, lb) + one(lb, la)) / 2.0


def off_palette(dom, style_palette, tol):
    """Share of the picture whose dominant colours are further than tol from every style-sheet colour."""
    lab_style = [rgb2lab(c) for c in style_palette]
    rows, off = [], 0.0
    for c, s in dom:
        lab = rgb2lab(c)
        j = min(range(len(lab_style)), key=lambda i: delta_e(lab, lab_style[i]))
        de = delta_e(lab, lab_style[j])
        rows.append({"colour": "#%02x%02x%02x" % c, "share": round(s, 3), "nearest": "#%02x%02x%02x" % style_palette[j], "delta_e": round(de, 1)})
        if de > tol:
            off += s
    total = sum(s for _, s in dom) or 1.0
    return off / total, rows


def hsv_hists(rgb_px, bins=16):
    hv, hs = [0.0] * bins, [0.0] * bins
    sv = ss = 0.0
    for r, g, b in rgb_px:
        mx, mn = max(r, g, b), min(r, g, b)
        v = mx / 255.0
        s = (mx - mn) / float(mx) if mx else 0.0
        hv[min(bins - 1, int(v * bins))] += 1
        hs[min(bins - 1, int(s * bins))] += 1
        sv += v
        ss += s
    n = float(len(rgb_px)) or 1.0
    return [x / n for x in hv], [x / n for x in hs], sv / n, ss / n


def hist_distance(a, b):
    """1-D earth mover's distance between two histograms, 0 (same) to 1 (opposite ends).
    Unlike a bin-by-bin difference it grows smoothly when a distribution shifts a little."""
    ca = cb = total = 0.0
    for p, q in zip(a, b):
        ca += p
        cb += q
        total += abs(ca - cb)
    return total / (len(a) - 1)


# --------------------------------------------------------------------------
# SSIM (uniform window, via integral images)
# --------------------------------------------------------------------------


def _integral(v, w, h):
    W = w + 1
    out = [0.0] * (W * (h + 1))
    for y in range(h):
        run = 0.0
        for x in range(w):
            run += v[y * w + x]
            out[(y + 1) * W + x + 1] = out[y * W + x + 1] + run
    return out


def ssim(a_rgb, b_rgb, w, h, win=7):
    ga = [0.299 * r + 0.587 * g + 0.114 * b for r, g, b in a_rgb]
    gb = [0.299 * r + 0.587 * g + 0.114 * b for r, g, b in b_rgb]
    win = min(win, w, h)
    if win % 2 == 0:
        win -= 1
    if win < 2:
        return 1.0 if ga == gb else 0.0
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    W = w + 1
    ia, ib = _integral(ga, w, h), _integral(gb, w, h)
    iaa = _integral([x * x for x in ga], w, h)
    ibb = _integral([x * x for x in gb], w, h)
    iab = _integral([x * y for x, y in zip(ga, gb)], w, h)
    n = float(win * win)

    def box(I, x, y):
        return I[(y + win) * W + x + win] - I[y * W + x + win] - I[(y + win) * W + x] + I[y * W + x]

    total, count = 0.0, 0
    for y in range(h - win + 1):
        for x in range(w - win + 1):
            ma, mb = box(ia, x, y) / n, box(ib, x, y) / n
            va = box(iaa, x, y) / n - ma * ma
            vb = box(ibb, x, y) / n - mb * mb
            cov = box(iab, x, y) / n - ma * mb
            total += ((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2))
            count += 1
    return total / count


# --------------------------------------------------------------------------
# Silhouette metrics
# --------------------------------------------------------------------------


def iou(ma, mb):
    inter = sum(1 for x, y in zip(ma, mb) if x and y)
    union = sum(1 for x, y in zip(ma, mb) if x or y)
    return (inter / float(union)) if union else float("nan")


def bbox(mask, w, h):
    xs = [i % w for i, m in enumerate(mask) if m]
    ys = [i // w for i, m in enumerate(mask) if m]
    if not xs:
        return None
    return min(xs), min(ys), max(xs) + 1, max(ys) + 1


def bbox_drift(ma, mb, w, h):
    """(centre offset as a share of the picture diagonal, width ratio, height ratio) render vs reference."""
    a, b = bbox(ma, w, h), bbox(mb, w, h)
    if not a or not b:
        return float("nan"), float("nan"), float("nan")
    ca = ((a[0] + a[2]) / 2.0, (a[1] + a[3]) / 2.0)
    cb = ((b[0] + b[2]) / 2.0, (b[1] + b[3]) / 2.0)
    off = math.hypot(ca[0] - cb[0], ca[1] - cb[1]) / math.hypot(w, h)
    return off, (b[2] - b[0]) / float(a[2] - a[0]), (b[3] - b[1]) / float(a[3] - a[1])


# --------------------------------------------------------------------------
# Contact sheet
# --------------------------------------------------------------------------


def contact_sheet(path, w, h, ref_rgb, ren_rgb, ma, mb):
    diff = [tuple(min(255, abs(p - q) * 2) for p, q in zip(a, b)) for a, b in zip(ref_rgb, ren_rgb)]
    overlay = []
    for x, y in zip(ma, mb):
        if x and y:
            overlay.append((255, 255, 255))  # both
        elif x:
            overlay.append((220, 60, 60))  # reference only: render is missing this
        elif y:
            overlay.append((60, 200, 220))  # render only: render has extra here
        else:
            overlay.append((40, 40, 40))
    gap = 4
    panels = [ref_rgb, ren_rgb, diff, overlay]
    sw = w * len(panels) + gap * (len(panels) - 1)
    out = []
    for yy in range(h):
        row = []
        for i, pan in enumerate(panels):
            row += pan[yy * w : (yy + 1) * w]
            if i < len(panels) - 1:
                row += [(255, 0, 255)] * gap
        out += row
    write_png(path, sw, h, out)


# --------------------------------------------------------------------------
# compare
# --------------------------------------------------------------------------

DEFAULT_MIN = {"iou": 0.90, "ssim": 0.60}
DEFAULT_MAX = {"palette_de": 15.0, "hist_v": 0.20, "hist_s": 0.20, "bbox_offset": 0.03, "off_palette": 0.25}


def compare_pair(ref_path, ren_path, a):
    ref, ren = read_png(ref_path), read_png(ren_path)
    tw, th = fit_size(ref.w, ref.h, a.size)
    notes = []
    if abs(ref.w / float(ref.h) - ren.w / float(ren.h)) > 0.02 * ref.w / float(ref.h):
        notes.append("picture shapes differ (%dx%d vs %dx%d); render was stretched to fit. Render at the reference's aspect ratio." % (ref.w, ref.h, ren.w, ren.h))
    ref, ren = resize(ref, tw, th), resize(ren, tw, th)
    bg = parse_hex(a.bg) if a.bg else None
    ma, bga = silhouette(ref, bg)
    mb, bgb = silhouette(ren, bg)
    if not any(ma) or not any(mb):
        notes.append("an empty silhouette was found; check --bg or that the render is not blank")
    ref_rgb = flatten_rgb(ref, ma, keep_bg=a.keep_bg)
    ren_rgb = flatten_rgb(ren, mb, keep_bg=a.keep_bg)
    fa = [p[:3] for p, m in zip(ref.px, ma) if m] or [p[:3] for p in ref.px]
    fb = [p[:3] for p, m in zip(ren.px, mb) if m] or [p[:3] for p in ren.px]
    dom_a, dom_b = dominant_colours(fa, a.k), dominant_colours(fb, a.k)
    hv_a, hs_a, mv_a, ms_a = hsv_hists(fa)
    hv_b, hs_b, mv_b, ms_b = hsv_hists(fb)
    off, wr, hr = bbox_drift(ma, mb, tw, th)
    m = {
        "iou": iou(ma, mb),
        "ssim": ssim(ref_rgb, ren_rgb, tw, th),
        "palette_de": palette_distance(dom_a, dom_b),
        "hist_v": hist_distance(hv_a, hv_b),
        "hist_s": hist_distance(hs_a, hs_b),
        "mean_v_delta": mv_b - mv_a,
        "mean_s_delta": ms_b - ms_a,
        "bbox_offset": off,
        "bbox_width_ratio": wr,
        "bbox_height_ratio": hr,
    }
    out = {
        "view": a.label or os.path.splitext(os.path.basename(ref_path))[0],
        "size": [tw, th],
        "background": {"reference": bga if bga == "alpha" else "#%02x%02x%02x" % bga, "render": bgb if bgb == "alpha" else "#%02x%02x%02x" % bgb},
        "metrics": m,
        "reference_palette": ["#%02x%02x%02x" % c + " %d%%" % round(s * 100) for c, s in dom_a],
        "render_palette": ["#%02x%02x%02x" % c + " %d%%" % round(s * 100) for c, s in dom_b],
        "notes": notes,
    }
    if a.palette:
        share, rows = off_palette(dom_b, parse_palette(a.palette), a.palette_tol)
        m["off_palette"] = share
        out["style_palette_check"] = rows
    lo = {"iou": a.min_iou, "ssim": a.min_ssim}
    hi = {"palette_de": a.max_palette_de, "hist_v": a.max_hist, "hist_s": a.max_hist, "bbox_offset": a.max_bbox_offset, "off_palette": a.max_off_palette}
    failing = []
    for key, floor in lo.items():
        if not (m[key] >= floor):
            failing.append(key)
    for key, cap in hi.items():
        if key in m and not (m[key] <= cap):
            failing.append(key)
    out["limits"] = {"min": lo, "max": {k: v for k, v in hi.items() if k in m}}
    out["failing"] = failing
    out["needs_owner_review"] = True
    if a.sheet:
        sheet_path = a.sheet
        if os.path.isdir(a.sheet) or a.sheet.endswith(("/", "\\")) or not a.sheet.lower().endswith(".png"):
            os.makedirs(a.sheet, exist_ok=True)
            sheet_path = os.path.join(a.sheet, out["view"] + "_sheet.png")
        contact_sheet(sheet_path, tw, th, ref_rgb, ren_rgb, ma, mb)
        out["sheet"] = sheet_path
    return out


FIXES = {
    "iou": "silhouette differs: check camera framing first, then proportions/shape (red = missing, cyan = extra in the sheet's outline panel)",
    "bbox_offset": "model sits off-centre vs the reference: fix camera framing or the model's origin",
    "ssim": "form/shading differs: look at the difference panel for where; check proportions, bevels, lighting and material contrast",
    "palette_de": "dominant colours differ: adjust base colours/materials toward the reference palette",
    "off_palette": "too much colour outside the style-sheet palette: recolour the offending materials",
    "hist_v": "brightness spread differs: adjust lighting, material value range or contrast",
    "hist_s": "saturation spread differs: adjust material saturation (or grade) toward the reference",
}

LABELS = [
    ("iou", "silhouette IoU", "%.3f", ">="),
    ("bbox_offset", "bbox centre drift", "%.3f", "<="),
    ("ssim", "SSIM", "%.3f", ">="),
    ("palette_de", "palette distance dE", "%.1f", "<="),
    ("off_palette", "off style palette", "%.2f", "<="),
    ("hist_v", "brightness hist dist", "%.3f", "<="),
    ("hist_s", "saturation hist dist", "%.3f", "<="),
]


def print_report(r):
    m = r["metrics"]
    print("view: %s  (measured at %dx%d)" % (r["view"], r["size"][0], r["size"][1]))
    for key, label, fmt, op in LABELS:
        if key not in m:
            continue
        lim = r["limits"]["min"].get(key) if op == ">=" else r["limits"]["max"].get(key)
        flag = "FAIL" if key in r["failing"] else "ok"
        print("  %-22s %s  (%s %s)  %s" % (label, fmt % m[key], op, lim, flag))
    print("  brightness drift       %+.3f  (render minus reference, 0-1)" % m["mean_v_delta"])
    print("  saturation drift       %+.3f" % m["mean_s_delta"])
    print("  bbox size ratio        w %.2f  h %.2f  (render / reference)" % (m["bbox_width_ratio"], m["bbox_height_ratio"]))
    print("  reference palette      " + "  ".join(r["reference_palette"]))
    print("  render palette         " + "  ".join(r["render_palette"]))
    if "style_palette_check" in r:
        print("  style palette check    " + "  ".join("%s->%s dE %.0f" % (x["colour"], x["nearest"], x["delta_e"]) for x in r["style_palette_check"]))
    for n in r["notes"]:
        print("  note: " + n)
    if "sheet" in r:
        print("  contact sheet          %s  (reference | render | difference | outline: red=missing, cyan=extra, white=both)" % r["sheet"])
    if r["failing"]:
        print("  FAILING: " + ", ".join(r["failing"]))
        for k in r["failing"]:
            print("    fix: " + FIXES[k])
    else:
        print("  No failing dimension.")


def cmd_compare(a):
    jobs = []
    if os.path.isdir(a.reference) and os.path.isdir(a.render):
        for name in sorted(os.listdir(a.reference)):
            if name.lower().endswith(".png") and os.path.isfile(os.path.join(a.render, name)):
                jobs.append((os.path.join(a.reference, name), os.path.join(a.render, name), os.path.splitext(name)[0]))
        if not jobs:
            raise SystemExit("no PNG files with the same name in both folders")
    else:
        jobs.append((a.reference, a.render, None))
    results = []
    for ref_path, ren_path, label in jobs:
        if label:
            a.label = label
        results.append(compare_pair(ref_path, ren_path, a))
    if a.json:
        print(json.dumps(results if len(results) > 1 else results[0], indent=2))
    else:
        for r in results:
            print_report(r)
            print()
        print("Owner review is still required. These numbers never pass an asset on their own.")
    return 1 if (a.strict and any(r["failing"] for r in results)) else 0


def cmd_palette(a):
    img = read_png(a.image)
    tw, th = fit_size(img.w, img.h, a.size)
    img = resize(img, tw, th)
    mask, _ = silhouette(img, parse_hex(a.bg) if a.bg else None)
    px = [p[:3] for p, m in zip(img.px, mask) if m] or [p[:3] for p in img.px]
    dom = dominant_colours(px, a.k)
    print("dominant colours of %s:" % a.image)
    for c, s in dom:
        print("  #%02x%02x%02x  %d%%" % (c[0], c[1], c[2], round(s * 100)))
    if a.palette:
        share, rows = off_palette(dom, parse_palette(a.palette), a.palette_tol)
        for x in rows:
            print("  %s -> nearest style colour %s, dE %.1f" % (x["colour"], x["nearest"], x["delta_e"]))
        print("share outside the style palette (dE > %.0f): %.0f%%" % (a.palette_tol, share * 100))
    return 0


# --------------------------------------------------------------------------
# selftest: two tiny synthetic images
# --------------------------------------------------------------------------


def _synthetic(path, x0, y0, colour, size=64):
    px = []
    for y in range(size):
        for x in range(size):
            inside = x0 <= x < x0 + 24 and y0 <= y < y0 + 24
            px.append(colour if inside else (255, 255, 255))
    write_png(path, size, size, px)


def cmd_selftest(a):
    with tempfile.TemporaryDirectory(prefix="lookmatch-selftest-") as tmp:
        ref = os.path.join(tmp, "reference.png")
        same = os.path.join(tmp, "same.png")
        near = os.path.join(tmp, "near.png")
        far = os.path.join(tmp, "far.png")
        _synthetic(ref, 6, 6, (200, 40, 40))
        _synthetic(same, 6, 6, (200, 40, 40))
        _synthetic(near, 10, 8, (190, 60, 50))  # shifted a little, slightly different red
        _synthetic(far, 38, 38, (30, 90, 200))  # opposite corner, blue, no overlap

        class A:  # the defaults the command line would give
            size, bg, label, keep_bg, k, palette, palette_tol = 256, None, None, False, 6, "#c82828,#ffffff", 20.0
            min_iou, min_ssim = DEFAULT_MIN["iou"], DEFAULT_MIN["ssim"]
            max_palette_de, max_hist, max_bbox_offset, max_off_palette = 15.0, 0.20, 0.03, 0.25
            sheet = os.path.join(tmp, "sheet.png")

        res = {}
        for name, path in (("identical", same), ("near", near), ("far", far)):
            res[name] = compare_pair(ref, path, A)
            print("== reference vs %s ==" % name)
            print_report(res[name])
            print()
        ok = True

        def check(cond, msg):
            nonlocal ok
            print(("PASS  " if cond else "FAIL  ") + msg)
            ok = ok and cond

        i, n, f = res["identical"]["metrics"], res["near"]["metrics"], res["far"]["metrics"]
        check(abs(i["iou"] - 1.0) < 1e-9 and i["ssim"] > 0.999 and i["palette_de"] < 0.5, "identical pair scores IoU 1, SSIM ~1, palette ~0")
        check(0.4 < n["iou"] < 0.9 and n["ssim"] < i["ssim"] and 0 < n["palette_de"] < 15, "slightly shifted/recoloured pair scores in between")
        check(f["iou"] < 0.05 and f["palette_de"] > 40 and f["ssim"] < n["ssim"], "far pair scores near-zero IoU and a large palette distance")
        check(res["identical"]["failing"] == [] and "iou" in res["near"]["failing"] and len(res["far"]["failing"]) >= 3, "failing dimensions are named")
        check(os.path.getsize(A.sheet) > 100, "contact sheet PNG was written")
        print("\nselftest " + ("passed" if ok else "FAILED"))
        return 0 if ok else 1


# --------------------------------------------------------------------------


def main(argv=None):
    p = argparse.ArgumentParser(description="Look-match checks: silhouette IoU, SSIM, palette and histogram distance, contact sheet.")
    sub = p.add_subparsers(dest="cmd", required=True)

    c = sub.add_parser("compare", help="reference vs render (two PNG files, or two folders with same-named PNGs)")
    c.add_argument("reference")
    c.add_argument("render")
    c.add_argument("--label", help="name for the view in the report")
    c.add_argument("--sheet", help="contact sheet PNG path (for folders: an output folder)")
    c.add_argument("--size", type=int, default=256, help="measure at this long-side size in px (default 256)")
    c.add_argument("--bg", help="background colour #rrggbb when it is not auto-detected; default: alpha, else the border colour")
    c.add_argument("--keep-bg", action="store_true", help="include the background in SSIM (default: neutral grey outside the silhouette)")
    c.add_argument("--k", type=int, default=6, help="dominant colours to extract (default 6)")
    c.add_argument("--palette", help="style-sheet palette as #rrggbb,#rrggbb,... to also report off-palette share")
    c.add_argument("--palette-tol", type=float, default=20.0, help="delta-E beyond which a colour counts as off-palette (default 20)")
    c.add_argument("--min-iou", type=float, default=DEFAULT_MIN["iou"])
    c.add_argument("--min-ssim", type=float, default=DEFAULT_MIN["ssim"])
    c.add_argument("--max-palette-de", type=float, default=DEFAULT_MAX["palette_de"])
    c.add_argument("--max-hist", type=float, default=DEFAULT_MAX["hist_v"], help="limit for brightness and saturation histogram distance")
    c.add_argument("--max-bbox-offset", type=float, default=DEFAULT_MAX["bbox_offset"])
    c.add_argument("--max-off-palette", type=float, default=DEFAULT_MAX["off_palette"])
    c.add_argument("--json", action="store_true")
    c.add_argument("--strict", action="store_true", help="exit 1 when any dimension fails (default: always exit 0)")
    c.set_defaults(fn=cmd_compare)

    pl = sub.add_parser("palette", help="dominant colours of one picture, optionally against a style palette")
    pl.add_argument("image")
    pl.add_argument("--k", type=int, default=6)
    pl.add_argument("--size", type=int, default=256)
    pl.add_argument("--bg")
    pl.add_argument("--palette")
    pl.add_argument("--palette-tol", type=float, default=20.0)
    pl.set_defaults(fn=cmd_palette)

    st = sub.add_parser("selftest", help="run on tiny generated images and print the numbers")
    st.set_defaults(fn=cmd_selftest)

    a = p.parse_args(argv)
    return a.fn(a)


if __name__ == "__main__":
    sys.exit(main())
