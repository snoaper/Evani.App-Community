// The small script "Compare before & after" adds to each page it serves
// (src/main/visualReview.ts), so the window (VisualCompare.tsx) can compare the
// two versions' words and keep them in step. It only talks to the page's
// parent, the compare view, with window.postMessage:
//
//   page -> view   ready   {path, title, words}: the page's visible words, in order
//                  scroll  {ratio}: how far down it is (0..1), when you scroll it
//                  at      {index, count}: which change "Next change" moved to
//   view -> page   mark    {indices, kind}: highlight those words ('added' green,
//                          'removed' red and struck through)
//                  scrollTo {ratio}, next {dir}, highlight {on}
//
// Kept as a plain string (not a compiled function), so the build can't change it.

export const COMPARE_SCRIPT = String.raw`(function () {
  if (window.__vibedeckCompare || window.parent === window) return;
  window.__vibedeckCompare = true;
  var KEY = '__vibedeckCompare';
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, TEXTAREA: 1, SELECT: 1, OPTION: 1 };
  var tokens = [];
  var marks = [];
  var current = -1;
  var quietUntil = 0;
  function post(m) {
    m[KEY] = 1;
    try { window.parent.postMessage(m, '*'); } catch (e) {}
  }
  function skipped(el) {
    for (; el; el = el.parentElement) {
      if (SKIP[el.tagName] || el.namespaceURI === 'http://www.w3.org/2000/svg') return true;
    }
    return false;
  }
  function collect() {
    tokens = [];
    var words = [];
    var root = document.body;
    if (!root) return words;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    var node;
    while ((node = walker.nextNode())) {
      var text = node.nodeValue;
      if (!text || !/\S/.test(text) || skipped(node.parentElement)) continue;
      var re = /\S+/g, m;
      while ((m = re.exec(text))) {
        tokens.push({ node: node, start: m.index, end: m.index + m[0].length });
        words.push(m[0]);
        if (words.length >= 60000) return words;
      }
    }
    return words;
  }
  function style() {
    if (document.getElementById('__vr-style')) return;
    var s = document.createElement('style');
    s.id = '__vr-style';
    s.textContent =
      '.__vr-added{background:rgba(46,204,113,.38)!important;box-shadow:0 0 0 1px rgba(39,174,96,.9);border-radius:2px}' +
      '.__vr-removed{background:rgba(231,76,60,.32)!important;box-shadow:0 0 0 1px rgba(192,57,43,.9);border-radius:2px;text-decoration:line-through}' +
      '.__vr-current{outline:3px solid #f39c12!important;outline-offset:2px}' +
      'html.__vr-off .__vr-added,html.__vr-off .__vr-removed{background:none!important;box-shadow:none!important;text-decoration:inherit}' +
      'html.__vr-off .__vr-current{outline:none!important}';
    (document.head || document.documentElement).appendChild(s);
  }
  function clearMarks() {
    for (var i = 0; i < marks.length; i++) {
      var span = marks[i], parent = span.parentNode;
      if (!parent) continue;
      parent.replaceChild(document.createTextNode(span.textContent), span);
      parent.normalize();
    }
    marks = [];
    current = -1;
  }
  function mark(indices, kind) {
    var byNode = new Map();
    for (var i = 0; i < indices.length; i++) {
      var t = tokens[indices[i]];
      if (!t) continue;
      var list = byNode.get(t.node);
      if (!list) byNode.set(t.node, (list = []));
      list.push(t);
    }
    byNode.forEach(function (list, node) {
      if (!node.parentNode) return;
      list.sort(function (a, b) { return a.start - b.start; });
      var text = node.nodeValue, ranges = [];
      for (var j = 0; j < list.length; j++) {
        var last = ranges[ranges.length - 1];
        if (last && /^\s*$/.test(text.slice(last.end, list[j].start))) last.end = list[j].end;
        else ranges.push({ start: list[j].start, end: list[j].end });
      }
      var frag = document.createDocumentFragment(), pos = 0;
      for (var k = 0; k < ranges.length; k++) {
        var r = ranges[k];
        if (r.start > pos) frag.appendChild(document.createTextNode(text.slice(pos, r.start)));
        var span = document.createElement('span');
        span.className = '__vr-' + kind;
        span.textContent = text.slice(r.start, r.end);
        frag.appendChild(span);
        marks.push(span);
        pos = r.end;
      }
      if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
      node.parentNode.replaceChild(frag, node);
    });
    marks.sort(function (a, b) { return a.compareDocumentPosition(b) & 4 ? -1 : 1; });
  }
  function maxScroll() {
    var d = document.scrollingElement || document.documentElement;
    return Math.max(0, d.scrollHeight - window.innerHeight);
  }
  window.addEventListener('scroll', function () {
    if (Date.now() < quietUntil) return;
    var max = maxScroll();
    post({ type: 'scroll', ratio: max > 0 ? window.scrollY / max : 0 });
  }, { passive: true });
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (e.source !== window.parent || !d || !d[KEY]) return;
    if (d.type === 'mark' && Array.isArray(d.indices)) {
      style();
      clearMarks();
      collect();
      mark(d.indices, d.kind === 'removed' ? 'removed' : 'added');
    } else if (d.type === 'scrollTo' && typeof d.ratio === 'number') {
      quietUntil = Date.now() + 200;
      window.scrollTo(0, Math.max(0, Math.min(1, d.ratio)) * maxScroll());
    } else if (d.type === 'next' && marks.length) {
      if (marks[current]) marks[current].classList.remove('__vr-current');
      current = (current + (d.dir < 0 ? -1 : 1) + marks.length) % marks.length;
      marks[current].classList.add('__vr-current');
      marks[current].scrollIntoView({ block: 'center' });
      post({ type: 'at', index: current, count: marks.length });
    } else if (d.type === 'highlight') {
      document.documentElement.classList.toggle('__vr-off', !d.on);
    }
  });
  function ready() {
    setTimeout(function () {
      post({ type: 'ready', path: location.pathname, title: document.title, words: collect() });
    }, 250);
  }
  if (document.readyState === 'complete') ready();
  else window.addEventListener('load', ready);
})();
`
