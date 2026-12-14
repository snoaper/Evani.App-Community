"use strict";
/* Evani.commons v1.5.27: measured differences between a round's capture and its reference picture (plateau.js uses them; the tab measures,
   so neither the author's own numbers nor a reviewer whose image commands are blocked are the only source). Chris, 2026-11-08: columns stop at
   3.0-3.5 for rounds while the reviewer writes "author pixel metrics remain unverified" (36% of reviews on the board) and asks for numbers it
   can't run. Ideas only (no code ported): Stechly et al. 2024 (a sound external check helps where self-critique doesn't), 3DCodeBench 2026
   (deterministic numeric feedback every round).
   Every function here is pure and works on { w, h, data } (RGBA bytes, the same size for both pictures); pmLoad decodes a project file. */
const PM_W = 256; // both pictures are compared at this width (the reference's aspect)

function pmLuma(img) { const n = img.w * img.h, Y = new Float32Array(n), d = img.data; for (let i = 0; i < n; i++) Y[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2]; return Y; }
function pmStats(Y, w, x0, y0, x1, y1) {
  let s = 0, s2 = 0, n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const v = Y[y * w + x]; s += v; s2 += v * v; n++; }
  if (!n) return { mean: 0, sd: 0 };
  const m = s / n; return { mean: m, sd: Math.sqrt(Math.max(0, s2 / n - m * m)) };
}
// Colour: 4x4x4 RGB bins; Hellinger distance 0 (same palette) .. 1 (nothing shared).
function pmHist(img) { const h = new Float64Array(64), d = img.data, n = img.w * img.h; for (let i = 0; i < n; i++) h[((d[i * 4] >> 6) << 4) | ((d[i * 4 + 1] >> 6) << 2) | (d[i * 4 + 2] >> 6)]++; for (let i = 0; i < 64; i++) h[i] /= n || 1; return h; }
function pmHellinger(a, b) { let bc = 0; for (let i = 0; i < a.length; i++) bc += Math.sqrt(a[i] * b[i]); return Math.sqrt(Math.max(0, 1 - bc)); }
function pmSobel(Y, w, h) {
  const g = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x, a = Y[i - w - 1], b = Y[i - w], c = Y[i - w + 1], d = Y[i - 1], f = Y[i + 1], p = Y[i + w - 1], q = Y[i + w], r = Y[i + w + 1];
    const gx = c + 2 * f + r - a - 2 * d - p, gy = p + 2 * q + r - a - 2 * b - c; g[i] = Math.sqrt(gx * gx + gy * gy);
  }
  return g;
}
function pmQuantile(arr, q) { const s = Array.from(arr).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0; }
const pmEdges = (g, t) => { const e = new Uint8Array(g.length); for (let i = 0; i < g.length; i++) e[i] = g[i] > t ? 1 : 0; return e; };
function pmDilate(e, w, h) { const o = new Uint8Array(e.length); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { if (!e[y * w + x]) continue; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = x + dx, Yy = y + dy; if (X >= 0 && Yy >= 0 && X < w && Yy < h) o[Yy * w + X] = 1; } } return o; }
function pmDice(a, b) { let i = 0, na = 0, nb = 0; for (let j = 0; j < a.length; j++) { na += a[j]; nb += b[j]; if (a[j] && b[j]) i++; } return na + nb ? 2 * i / (na + nb) : 1; }
const pmDensity = e => { let n = 0; for (let i = 0; i < e.length; i++) n += e[i]; return e.length ? n / e.length : 0; };
// Fine detail: mean |Y - its 3x3 box blur| (what reviewers measured as "fine-detail MAE").
function pmDetail(Y, w, h) { let s = 0, n = 0; for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { let b = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) b += Y[(y + dy) * w + x + dx]; s += Math.abs(Y[y * w + x] - b / 9); n++; } return n ? s / n : 0; }
// Horizon: the row (5%..95% down) that best splits the picture into a brighter part above and a different part below (two-part fit of row means).
function pmHorizon(Y, w, h) {
  const rows = new Float64Array(h); for (let y = 0; y < h; y++) { let s = 0; for (let x = 0; x < w; x++) s += Y[y * w + x]; rows[y] = s / w; }
  const pre = [0]; for (let y = 0; y < h; y++) pre.push(pre[y] + rows[y]);
  let best = -1, at = 0;
  for (let y = Math.max(1, Math.round(h * 0.05)); y < Math.round(h * 0.95); y++) { const a = pre[y] / y, b = (pre[h] - pre[y]) / (h - y), sc = Math.abs(a - b) * Math.sqrt(y * (h - y)) / h; if (sc > best) { best = sc; at = y; } }
  return h ? at / h : 0;
}
// Silhouette (object references on a plain backdrop): pixels far from the border's median colour.
function pmMask(img) {
  const { w, h, data: d } = img, bd = [];
  for (let x = 0; x < w; x++) bd.push(x, (h - 1) * w + x); for (let y = 0; y < h; y++) bd.push(y * w, y * w + w - 1);
  const med = [0, 1, 2].map(c => pmQuantile(bd.map(i => d[i * 4 + c]), 0.5)), m = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) { const dr = d[i * 4] - med[0], dg = d[i * 4 + 1] - med[1], db = d[i * 4 + 2] - med[2]; m[i] = dr * dr + dg * dg + db * db > 40 * 40 ? 1 : 0; }
  return m;
}
function pmIoU(a, b) { let i = 0, u = 0; for (let j = 0; j < a.length; j++) { if (a[j] || b[j]) u++; if (a[j] && b[j]) i++; } return u ? i / u : 1; }
const pmR2 = v => Math.round(v * 100) / 100, pmR1 = v => Math.round(v * 10) / 10;
/* v1.5.34 judge region (ref_classes.json "subjects"; refclass.js subjectRegion): a sky item is measured only above the REFERENCE's horizon
   line (both pictures cropped to the same rows, a 2% margin off the line), so the ground band in a player-camera picture no longer weighs in
   the histogram, edges, detail or the worst cell. rows "below" is the mirror. A horizon closer than 10% to the edge falls back to the whole. */
function pmCrop(img, y0, y1) { const { w } = img, n = Math.max(0, y1 - y0); return { w, h: n, data: img.data.slice(y0 * w * 4, y1 * w * 4) }; }
function pmRegionRows(ref, rows) {
  const h = ref.h, hz = pmHorizon(pmLuma(ref), ref.w, h), m = Math.max(1, Math.round(h * 0.02)), at = Math.round(hz * h);
  if (rows === "above" && at - m >= Math.round(h * 0.1)) return [0, at - m];
  if (rows === "below" && h - (at + m) >= Math.round(h * 0.1)) return [at + m, h];
  return null;
}
/* The comparison. opts.object: also the silhouette overlap. opts.region { rows: "above"|"below", label }: measure only those rows (the
   horizon measure stays on the whole picture). Returns plain numbers (rounded) and the 3x3 cell that differs most. */
function pmCompare(ref, cap, opts) {
  if (!ref || !cap || ref.w !== cap.w || ref.h !== cap.h) throw new Error("pmCompare needs two pictures of the same size");
  const R = opts && opts.region && opts.region.rows ? pmRegionRows(ref, opts.region.rows) : null;
  if (R) {
    const out = pmCompare(pmCrop(ref, R[0], R[1]), pmCrop(cap, R[0], R[1]), Object.assign({}, opts, { region: null }));
    out.horizon = { ref: Math.round(pmHorizon(pmLuma(ref), ref.w, ref.h) * 100), cap: Math.round(pmHorizon(pmLuma(cap), cap.w, cap.h) * 100) };
    out.size = [ref.w, ref.h];
    out.region = { label: String(opts.region.label || (opts.region.rows === "above" ? "above the horizon" : "below the horizon")), rows: [Math.round(R[0] / ref.h * 100), Math.round(R[1] / ref.h * 100)] };
    return out;
  }
  const { w, h } = ref, Yr = pmLuma(ref), Yc = pmLuma(cap), gr = pmSobel(Yr, w, h), gc = pmSobel(Yc, w, h), t = pmQuantile(gr, 0.9) || 1;
  const er = pmEdges(gr, t), ec = pmEdges(gc, t), lr = pmStats(Yr, w, 0, 0, w, h), lc = pmStats(Yc, w, 0, 0, w, h);
  const grid = [];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    const x0 = Math.round(c * w / 3), x1 = Math.round((c + 1) * w / 3), y0 = Math.round(r * h / 3), y1 = Math.round((r + 1) * h / 3), a = pmStats(Yr, w, x0, y0, x1, y1), b = pmStats(Yc, w, x0, y0, x1, y1);
    grid.push({ row: r + 1, col: c + 1, ref: [pmR1(a.mean), pmR1(a.sd)], cap: [pmR1(b.mean), pmR1(b.sd)], off: Math.abs(a.mean - b.mean) + Math.abs(a.sd - b.sd) });
  }
  const worst = grid.slice().sort((a, b) => b.off - a.off)[0];
  const out = {
    size: [w, h], hist: pmR2(pmHellinger(pmHist(ref), pmHist(cap))),
    luma: { ref: [pmR1(lr.mean), pmR1(lr.sd)], cap: [pmR1(lc.mean), pmR1(lc.sd)] },
    detail: { ref: pmR2(pmDetail(Yr, w, h)), cap: pmR2(pmDetail(Yc, w, h)) },
    edges: { ref: pmR2(pmDensity(er) * 100), cap: pmR2(pmDensity(ec) * 100), overlap: pmR2(pmDice(pmDilate(er, w, h), pmDilate(ec, w, h))) },
    horizon: { ref: Math.round(pmHorizon(Yr, w, h) * 100), cap: Math.round(pmHorizon(Yc, w, h) * 100) },
    worst: worst ? { row: worst.row, col: worst.col, ref: worst.ref, cap: worst.cap } : null
  };
  if (opts && opts.object) out.silhouette = pmR2(pmIoU(pmMask(ref), pmMask(cap)));
  return out;
}
const PM_ROWN = ["top", "middle", "bottom"], PM_COLN = ["left", "centre", "right"];
/* One plain line per measure, for briefs and review requests. */
function pmText(m) {
  if (!m) return "";
  const L = [
    "colour histogram distance " + m.hist.toFixed(2) + " (0 = same palette, 1 = none shared)",
    "luminance mean/SD " + m.luma.cap[0] + "/" + m.luma.cap[1] + " vs reference " + m.luma.ref[0] + "/" + m.luma.ref[1],
    "fine detail " + m.detail.cap + " vs " + m.detail.ref,
    "edge density " + m.edges.cap + "% vs " + m.edges.ref + "%, edge overlap " + m.edges.overlap.toFixed(2) + " (1 = same edges)",
    "horizon " + m.horizon.cap + "% down vs " + m.horizon.ref + "%"
  ];
  if (m.silhouette != null) L.push("silhouette overlap " + m.silhouette.toFixed(2) + " (1 = same outline)");
  if (m.worst) L.push("cell differing most: " + PM_ROWN[m.worst.row - 1] + " " + PM_COLN[m.worst.col - 1] + (m.region ? " of that region" : "") + " (mean/SD " + m.worst.cap[0] + "/" + m.worst.cap[1] + " vs " + m.worst.ref[0] + "/" + m.worst.ref[1] + ")");
  return (m.region ? "judge region only, " + m.region.label + " (rows " + m.region.rows[0] + "-" + m.region.rows[1] + "% down; everything else is context and not measured): " : "") + L.join("; ");
}
/* A project picture as { w, h, data } at width W (height from aspect, or a fixed h). Needs the host's files.read and createImageBitmap. */
async function pmLoad(path, W, H) {
  const E = window.evani; if (!E || !E.files || typeof E.files.read !== "function") throw new Error("no files.read");
  const rel = typeof projectRel === "function" ? projectRel(path) || path : path;
  const f = await E.files.read(rel, "base64"), bin = atob(String((f && f.base64) || "")), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  const bmp = await createImageBitmap(new Blob([u], { type: (f && f.mime) || "image/png" }));
  const w = W || PM_W, h = H || Math.max(8, Math.round(w * bmp.height / bmp.width));
  const cv = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
  const cx = cv.getContext("2d"); cx.drawImage(bmp, 0, 0, w, h); if (bmp.close) bmp.close();
  return { w, h, data: cx.getImageData(0, 0, w, h).data };
}
async function pmMeasure(refPath, capPath, object, region) {
  const ref = await pmLoad(refPath, PM_W), cap = await pmLoad(capPath, ref.w, ref.h);
  return pmCompare(ref, cap, { object: !!object, region: region || null });
}
