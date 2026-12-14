/* Evani radar chart (v1.5.36): one standalone file, no dependencies and no tab globals, so the Evani.commons tab and the Evani.commons website
   draw the same chart from the same data. In a page it defines window.EvaniRadar; in Node, module.exports.

   Data (one scored round, as the tab stores it in r.cat and the package carries it in commons.json score.categories):
     { scores:  { silhouette: 0-20, structure: 0-20, material: 0-20, colour: 0-20, lighting: 0-20 },   whole numbers
       reasons: { <id>: "short reason" },          optional (the reviewer writes the reason first, then the score)
       total:   0-100,                             optional: the weighted total (silhouette 25, structure 25, material 20, colour 15, lighting 15)
       best:    { scores: {...}, label: "Best: round 3" }   optional: drawn solid; the round itself is then dashed
       label:   "Round 5" }                        optional
   radarSVG(data, opts) returns an SVG string: five fixed axes in a fixed order, rings at 5/10/15/20 (20 is the reference), outlines with a
   light fill only, the number beside each axis, role="img" with a title and a desc that list every value (it never relies on area or colour).
   opts: { size: CSS px width (default: one CSS px per unit, 340 small, 584 big), big: larger type for an enlarged view, id: a unique prefix for title/desc ids, title,
           worse: with data.best drawn, mark every axis where the round is lower than it (▼, both numbers, --radar-worse; tab 1.5.199) }.
   radarBarsHTML(data, opts) returns the same values as a compact bar list (opts.delta: true for each category's change against data.best, or an object { <id>: change }; opts.focus: the id to mark; opts.big).
   Colours come from CSS variables with fallbacks: --radar-cur, --radar-best, --radar-grid, --radar-text, --radar-mut, --radar-worse. */
(function (root) {
  "use strict";
  var AXES = [
    { id: "silhouette", name: "Silhouette", long: "Silhouette and shape", w: 25 },
    { id: "structure", name: "Structure", long: "Structure and separation", w: 25 },
    { id: "material", name: "Material", long: "Material and texture", w: 20 },
    { id: "colour", name: "Colour", long: "Colour", w: 15 },
    { id: "lighting", name: "Lighting", long: "Lighting and scale", w: 15 }
  ];
  var MAX = 20, RINGS = [5, 10, 15, 20];
  var C = { cur: "var(--radar-cur,#339cff)", best: "var(--radar-best,#b893ff)", grid: "var(--radar-grid,#3a3a44)", text: "var(--radar-text,#ececf0)", mut: "var(--radar-mut,#9a9aa6)", worse: "var(--radar-worse,#ff6b6b)" };
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function val(sc, id) { var v = sc && Number(sc[id]); return isFinite(v) ? Math.max(0, Math.min(MAX, v)) : 0; }
  function has(sc) { return !!sc && AXES.every(function (a) { return isFinite(Number(sc[a.id])); }); }
  function total(sc) { var t = 0; AXES.forEach(function (a) { t += val(sc, a.id) * a.w; }); return Math.round(t / MAX * 10) / 10; }
  function fmt(t) { return String(Math.round(t * 10) / 10); }
  // Axis i points straight up for i = 0, then clockwise every 72 degrees.
  function at(i, r) { var a = -Math.PI / 2 + i * 2 * Math.PI / AXES.length; return [r * Math.cos(a), r * Math.sin(a)]; }
  function pts(fn, R) { return AXES.map(function (a, i) { var p = at(i, fn(a) / MAX * R); return p[0].toFixed(2) + "," + p[1].toFixed(2); }).join(" "); }
  function desc(d) {
    var parts = AXES.map(function (a) { return a.long + " " + val(d.scores, a.id) + " of " + MAX + (d.reasons && d.reasons[a.id] ? " (" + d.reasons[a.id] + ")" : ""); });
    var t = d.total != null && isFinite(+d.total) ? +d.total : total(d.scores);
    var s = (d.label ? d.label + ": " : "") + parts.join("; ") + "; total " + fmt(t) + " of 100.";
    if (d.best && has(d.best.scores)) s += " " + (d.best.label || "Best version") + ": " + AXES.map(function (a) { return a.name.toLowerCase() + " " + val(d.best.scores, a.id); }).join(", ") + ".";
    return s;
  }
  function radarSVG(d, o) {
    d = d || {}; o = o || {};
    var big = !!o.big, R = big ? 120 : 52, fs = big ? 15 : 10.5, gap = big ? 14 : 7, mx = big ? 172 : 84, top = fs + gap + 4, bot = fs + gap + 4;
    var id = String(o.id || "rd" + Math.random().toString(36).slice(2, 8)).replace(/[^\w-]/g, "");
    var y0 = -(R + top), h = R + top + R * Math.sin(54 * Math.PI / 180) + bot + fs, x0 = -(R + mx), w = 2 * (R + mx);
    var size = +o.size || Math.round(w), bestOn = !!(d.best && has(d.best.scores)), t = d.total != null && isFinite(+d.total) ? +d.total : total(d.scores);
    // opts.worse (2026-12-07, the owner: "make it obvious ... where it differentiates"): with a best/live outline drawn, every axis
    // where the round is lower than it is marked: its point and label in --radar-worse, a ▼ and both numbers, and the
    // description names them (never colour alone).
    var markWorse = !!o.worse && bestOn;
    var lowerIn = markWorse ? AXES.filter(function (a) { return val(d.scores, a.id) < val(d.best.scores, a.id); }) : [];
    var worseWords = lowerIn.length ? " Lower than " + (d.best.label || "the other version") + " in: " + lowerIn.map(function (a) { return a.long.toLowerCase() + " (" + val(d.scores, a.id) + " against " + val(d.best.scores, a.id) + ")"; }).join(", ") + "." : "";
    var s = '<svg class="evradar' + (big ? " big" : "") + '" xmlns="http://www.w3.org/2000/svg" viewBox="' + [x0, y0, w, h].map(function (n) { return n.toFixed(1); }).join(" ") + '" width="' + size + '" height="' + Math.round(size * h / w) +
      '" role="img" aria-labelledby="' + id + "-t " + id + '-d" data-total="' + fmt(t) + '" style="max-width:100%;height:auto;display:block;overflow:visible">';
    s += '<title id="' + id + '-t">' + esc(o.title || ((d.label ? d.label + ": " : "") + "category scores, total " + fmt(t) + " of 100")) + '</title><desc id="' + id + '-d">' + esc(desc(d) + worseWords) + "</desc>";
    RINGS.forEach(function (rv) { s += '<polygon class="ring" data-ring="' + rv + '" points="' + pts(function () { return rv; }, R) + '" style="fill:none;stroke:' + C.grid + ";stroke-width:" + (rv === MAX ? 1.4 : 0.8) + (rv === MAX ? "" : ";stroke-dasharray:2 3") + '"/>'; });
    AXES.forEach(function (a, i) { var p = at(i, R); s += '<line x1="0" y1="0" x2="' + p[0].toFixed(2) + '" y2="' + p[1].toFixed(2) + '" style="stroke:' + C.grid + ';stroke-width:.8"/>'; });
    if (big) RINGS.forEach(function (rv) { var p = at(0, rv / MAX * R); s += '<text x="4" y="' + (p[1] + 4).toFixed(1) + '" style="font:' + (fs - 4) + "px system-ui,sans-serif;fill:" + C.mut + '">' + rv + "</text>"; });
    if (bestOn) s += '<polygon class="series best" points="' + pts(function (a) { return val(d.best.scores, a.id); }, R) + '" style="fill:' + C.best + ";fill-opacity:.12;stroke:" + C.best + ";stroke-width:" + (big ? 2.2 : 1.6) + ';stroke-linejoin:round"/>';
    s += '<polygon class="series cur" points="' + pts(function (a) { return val(d.scores, a.id); }, R) + '" style="fill:' + C.cur + ";fill-opacity:" + (bestOn ? ".06" : ".14") + ";stroke:" + C.cur + ";stroke-width:" + (big ? 2.4 : 1.7) + (bestOn ? ";stroke-dasharray:" + (big ? "7 5" : "4 3") : "") + ';stroke-linejoin:round"/>';
    AXES.forEach(function (a, i) {
      var v = val(d.scores, a.id), p = at(i, v / MAX * R), q = at(i, R + gap), anchor = Math.abs(q[0]) < 1 ? "middle" : q[0] > 0 ? "start" : "end";
      var ty = i === 0 ? q[1] - 2 : q[1] + (q[1] > 0 ? fs * 0.9 : fs * 0.35);
      var bv = bestOn ? val(d.best.scores, a.id) : null, down = markWorse && v < bv;
      s += '<circle class="pt' + (down ? " worse" : "") + '" data-axis="' + a.id + '" data-v="' + v + '" cx="' + p[0].toFixed(2) + '" cy="' + p[1].toFixed(2) + '" r="' + (big ? 3.4 : 2.4) * (down ? 1.5 : 1) + '" style="fill:' + (down ? C.worse : C.cur) + '"/>';
      s += '<text class="ax' + (down ? " worse" : "") + '" data-axis="' + a.id + '"' + (down ? ' data-drop="' + fmt(bv - v) + '"' : "") + ' x="' + q[0].toFixed(1) + '" y="' + ty.toFixed(1) + '" text-anchor="' + anchor + '" style="font:' + fs + "px system-ui,'Segoe UI',sans-serif;fill:" + (down ? C.worse : C.mut) + (down ? ";font-weight:600" : "") + '">' + (down ? "▼ " : "") + esc(a.name) +
        ' <tspan class="axv" style="font-weight:700;fill:' + (down ? C.worse : C.text) + '">' + v + "</tspan>" + (bestOn && (big || down) ? '<tspan style="fill:' + (down ? C.worse : C.mut) + ";font-size:" + (fs - 2) + 'px"> / ' + bv + "</tspan>" : "") + "</text>";
    });
    return s + "</svg>";
  }
  function radarBarsHTML(d, o) {
    d = d || {}; o = o || {};
    var dObj = o.delta && typeof o.delta === "object" ? o.delta : null, bestOn = !!(dObj || (o.delta && d.best && has(d.best.scores))), focus = o.focus || "";
    var h = '<ul class="evrbars" style="list-style:none;margin:0;padding:0;display:grid;gap:2px;font-size:' + (o.big ? 14 : 12) + 'px;min-width:0">';
    AXES.forEach(function (a) {
      var v = val(d.scores, a.id), dl = dObj ? (isFinite(Number(dObj[a.id])) && dObj[a.id] !== null ? Number(dObj[a.id]) : null) : bestOn ? v - val(d.best.scores, a.id) : null, f = focus === a.id;
      h += '<li data-axis="' + a.id + '" data-v="' + v + '" style="display:grid;grid-template-columns:minmax(0,1fr) ' + (o.big ? "120px" : "56px") + " 2.2em" + (bestOn ? " 2.6em" : "") + ';gap:6px;align-items:center;min-width:0"' + (d.reasons && d.reasons[a.id] && !o.big ? ' title="' + esc(d.reasons[a.id]) + '"' : "") + ">" +
        '<span style="min-width:0;overflow-wrap:anywhere' + (f ? ";font-weight:600" : "") + '">' + esc(o.big ? a.long : a.name) + (f ? " ◎" : "") + "</span>" +
        '<span aria-hidden="true" style="height:6px;border-radius:3px;background:rgba(127,127,127,.25);overflow:hidden"><span style="display:block;height:100%;width:' + Math.round(v / MAX * 100) + '%;background:' + C.cur + '"></span></span>' +
        '<b style="text-align:right">' + v + "</b>" + (bestOn ? '<span style="text-align:right;color:' + C.mut + '">' + (dl == null ? "" : dl > 0 ? "+" + dl : dl === 0 ? "±0" : dl) + "</span>" : "") + "</li>";
    });
    return h + "</ul>";
  }
  var api = { AXES: AXES, MAX: MAX, RINGS: RINGS, radarSVG: radarSVG, radarBarsHTML: radarBarsHTML, radarDesc: desc, radarTotal: total };
  if (typeof module === "object" && module && module.exports) module.exports = api;
  else root.EvaniRadar = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
