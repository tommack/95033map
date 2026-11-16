// Drawing and geometry shared by the public map (site/app.js) and the layout editor
// (tools/layout-editor/editor.js), so the editor shows what the map will. Pure functions only:
// each side keeps its own data model and passes in what these need.
//
// Coordinates are map units (meters in the layout's plane, y down); k is map units per screen pixel.

import { VILLAGE } from './place-icons.mjs';

// Line widths in pixels for each tier of road (1 highway, 2 main road, 3 secondary road, 4 connector,
// 5 back road, 6 local road).
export const TIER_W = [7, 5.5, 4.2, 3, 2.6, 2.6];
export const MINOR = '#a3a29b';
// Each tier's color, from --t1 … --t6 in the stylesheets, so it follows light and dark mode.
export const tierColor = (t) => `var(--t${t})`;
// Side roads closer together than BUNCH_PX on screen are bunched into a branch BUNCH_LEN long.
export const BUNCH_PX = 24, BUNCH_LEN = 20;
// A place's badge: radius, and its gap from the line's edge, in pixels.
export const PLACE_R = 10.4, PLACE_GAP = 6;
export const BACK_ROAD = 5;   // the road tiers: 1 highway … 5 back road, 6 local road

export const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const lerp = (a, b, m) => [a[0] + (b[0] - a[0]) * m, a[1] + (b[1] - a[1]) * m];
export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const fmt = (n) => n.toFixed(1);
export const unit = (a, b) => { const L = dist(a, b) || 1; return [(b[0] - a[0]) / L, (b[1] - a[1]) / L]; };
export const pathLen = (pts) => pts.reduce((a, q, i) => a + (i ? dist(pts[i - 1], q) : 0), 0);
// Do two boxes ({ x0, y0, x1, y1 }) overlap, or a box and any in a list?
export const overlaps = (b, list) => list.some((o) => b.x0 < o.x1 && b.x1 > o.x0 && b.y0 < o.y1 && b.y1 > o.y0);
// A box made smaller by d each side (no further than its middle): a label that was there already may
// overlap the others by that much.
export function shrink(b, d) {
  const dx = Math.min(d, (b.x1 - b.x0) / 2), dy = Math.min(d, (b.y1 - b.y0) / 2);
  return { x0: b.x0 + dx, x1: b.x1 - dx, y0: b.y0 + dy, y1: b.y1 - dy };
}
// Whether segment a–b passes through box (clipped against it, Liang–Barsky).
export function segHitsBox(a, b, box) {
  let t0 = 0, t1 = 1;
  const dx = b[0] - a[0], dy = b[1] - a[1];
  for (const [p, q] of [[-dx, a[0] - box.x0], [dx, box.x1 - a[0]], [-dy, a[1] - box.y0], [dy, box.y1 - a[1]]]) {
    if (p === 0) { if (q < 0) return false; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; }
  }
  return true;
}

// ---------- lines ----------
// Closest point to p on segment a–b: s is the fraction along it, d the distance.
export function segProject(a, b, p) {
  const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy;
  const s = L2 ? clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2, 0, 1) : 0;
  return { s, d: Math.hypot(a[0] + s * dx - p[0], a[1] + s * dy - p[1]) };
}
// A line's schematic anchors are { x, y, t }, t the fraction along the real road. The point at t
// (linear between anchors), and back: the closest point to p, as { t, d, i } (i: segment index).
export function anchorsAt(an, t) {
  for (let i = 1; i < an.length; i++) {
    if (t <= an[i].t || i === an.length - 1) {
      const s = (t - an[i - 1].t) / ((an[i].t - an[i - 1].t) || 1);
      return lerp([an[i - 1].x, an[i - 1].y], [an[i].x, an[i].y], clamp(s, 0, 1));
    }
  }
}
export function anchorsProject(an, p) {
  let best = { t: 0, d: Infinity, i: 0 };
  for (let i = 1; i < an.length; i++) {
    const A = an[i - 1], B = an[i], r = segProject([A.x, A.y], [B.x, B.y], p);
    if (r.d < best.d) best = { t: A.t + r.s * (B.t - A.t), d: r.d, i: i - 1 };
  }
  return best;
}

// ---------- line ends ----------
// Two chevrons past the end of a line that runs off the map (or into a map exit). w: the line's
// width in pixels.
export function chevrons(w, k) {
  w *= k;
  const h = Math.max(w * 1.2, 6 * k), a = h * 0.9;
  const gap = Math.max(w * 0.6, 3.5 * k) + a, sp = Math.max(w * 1.1, 6 * k);
  return { h, a, gap, sp, sw: Math.max(w * 0.6, 2.2 * k), extent: gap + sp };
}
export function chevronSvg(x, y, ux, uy, c, col) {
  let d = '';
  for (let i = 0; i < 2; i++) {
    const cx = x + ux * (c.gap + i * c.sp), cy = y + uy * (c.gap + i * c.sp), bx = cx - ux * c.a, by = cy - uy * c.a;
    d += `<path d="M${fmt(bx - uy * c.h)} ${fmt(by + ux * c.h)}L${fmt(cx)} ${fmt(cy)}L${fmt(bx + uy * c.h)} ${fmt(by - ux * c.h)}" stroke-opacity="${i ? 0.5 : 1}"/>`;
  }
  return `<g fill="none" stroke="${col}" stroke-width="${fmt(c.sw)}" stroke-linecap="round" stroke-linejoin="round">${d}</g>`;
}
// Text just past a line's end at tip, heading [dx, dy]: beside it for a line ending sideways, above or
// below for one ending up or down. lines: strings or [text, extra tspan attributes]; tw: the widest
// line's width. Returns '' (and places nothing) if it would overlap a box in placed.
// blocked(box), if given, can rule out more than the labels already placed (lines it would cross).
// slack: how far it may overlap them (see shrink).
export function tipText(tip, [dx, dy], gap, lines, fs, tw, placed, attrs, blocked, slack = 0) {
  lines = lines.map((l) => (Array.isArray(l) ? l : [l, '']));
  const lh = fs * 1.2, th = lh * lines.length;
  let x = tip[0] + dx * gap, y = tip[1] + dy * gap, anchor = 'middle', box;
  if (Math.abs(dx) > 0.38) {
    anchor = dx > 0 ? 'start' : 'end';
    box = { x0: dx > 0 ? x : x - tw, x1: dx > 0 ? x + tw : x, y0: y - th / 2, y1: y + th / 2 };
  } else {
    y += ((dy > 0 ? 1 : -1) * th) / 2;
    box = { x0: x - tw / 2, x1: x + tw / 2, y0: y - th / 2, y1: y + th / 2 };
  }
  if (overlaps(slack ? shrink(box, slack) : box, placed) || blocked?.(box)) return '';
  placed.push(box);
  const y0 = y - th / 2 + lh / 2;
  // transform-origin: where it's held still if the map scales it (the public map, between label passes).
  return `<text text-anchor="${anchor}" font-size="${fs}" style="transform-origin:${fmt(x)}px ${fmt(y)}px" ${attrs}>` +
    lines.map(([l, a], i) => `<tspan x="${fmt(x)}" y="${fmt(y0 + i * lh)}" dy="0.35em"${a ? ' ' + a : ''}>${esc(l)}</tspan>`).join('') + '</text>';
}

// ---------- neighborhoods and places ----------
// A neighborhood: a big circle with a village icon in it (dots: false leaves it off, when its name is inside).
export function areaSvg(x, y, r, k, { stroke = 'var(--node-stroke)', dots = true } = {}) {
  // Maki's village spans about 12 of its 15 units: drawn so it's about half the circle across.
  const s = r * 1.25;
  return `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${r}" fill="var(--node-fill)" stroke="${stroke}" stroke-width="${2.5 * k}"/>` +
    (dots ? `<g transform="translate(${fmt(x - s / 2)} ${fmt(y - s / 2)}) scale(${(s / 15).toFixed(3)})" fill="${stroke}">${VILLAGE}</g>` : '');
}
// Where a place on a line is: the point at t (pointAt(t) gives the line's drawn points), and the unit
// normal toward the side it's on (side: +1 or -1, the sign of the cross product with y down).
export function placeSpot(pointAt, t, side) {
  const a = pointAt(Math.max(0, t - 0.01)), b = pointAt(Math.min(1, t + 0.01)), L = dist(a, b) || 1;
  return { at: pointAt(t), n: [-(b[1] - a[1]) / L * side, (b[0] - a[0]) / L * side] };
}

// A corner place: one at a junction (its t is 0 or 1, and it has corner: true), like a corner store.
// Its tick starts at the edge of the junction's dot (c its center, r its radius) and points into the
// wedge between its own line and the next line round on its side: own is the unit vector along its
// line away from the junction, others the same for the junction's other lines, n its side's normal
// (from placeSpot). With no other line there, it points straight out to its side.
export function cornerSpot(c, own, others, n, r) {
  const s = Math.sign(own[0] * n[1] - own[1] * n[0]) || 1;
  let gap = Infinity;
  for (const u of others) {
    let a = s * Math.atan2(own[0] * u[1] - own[1] * u[0], own[0] * u[0] + own[1] * u[1]);
    if (a <= 1e-3) a += 2 * Math.PI;
    gap = Math.min(gap, a);
  }
  const half = (Number.isFinite(gap) ? gap : Math.PI) / 2, th = s * half, cs = Math.cos(th), sn = Math.sin(th);
  const d = [own[0] * cs - own[1] * sn, own[0] * sn + own[1] * cs];
  return { at: [c[0] + d[0] * r, c[1] + d[1] * r], n: d, half, c };
}
// A corner place's badge: out along its wedge, past the junction's dot (r), and in a narrow wedge far
// enough out to clear the lines either side (lineW: the wider one's width in pixels).
export function cornerBadge(spot, r, lineW, k) {
  const R = PLACE_R * k, need = (R + (lineW / 2 + 2) * k) / Math.sin(Math.min(spot.half, Math.PI / 2));
  const off = Math.max(r + (PLACE_GAP * k) + R, need);
  return { r: R, c: [spot.c[0] + spot.n[0] * off, spot.c[1] + spot.n[1] * off] };
}
// The unit vector along a line leaving its end at t (0 or 1); pointAt(t) gives its drawn points.
export function awayFrom(pointAt, t) {
  const a = pointAt(t), b = pointAt(t ? 0.99 : 0.01), L = dist(a, b) || 1;
  return [(b[0] - a[0]) / L, (b[1] - a[1]) / L];
}

// Its badge's center, beside the line (lineW: the line's width in pixels) on the place's side.
export function placeBadge({ at, n }, lineW, k) {
  const off = (lineW / 2 + PLACE_GAP + PLACE_R) * k;
  return { r: PLACE_R * k, c: [at[0] + n[0] * off, at[1] + n[1] * off] };
}

// A badge that would cover something (blocked(c, r): another line, a junction, another badge) moves
// along its line a few pixels at a time, either way, up to PLACE_SLIDE pixels; never to the other side
// (that's where the place is). len: the line's drawn length. With nowhere clear, it stays where it was.
export const PLACE_SLIDE = 48;
export function placeFit(pointAt, t, side, lineW, k, len, blocked) {
  const at = (t) => {
    const spot = placeSpot(pointAt, t, side);
    return { ...spot, ...placeBadge(spot, lineW, k) };
  };
  const first = at(t);
  if (blocked(first.c, first.r)) {
    const dt = (4 * k) / (len || 1);
    for (let i = 1; i * 4 <= PLACE_SLIDE; i++) {
      for (const tt of [t - i * dt, t + i * dt]) {
        if (tt < 0 || tt > 1) continue;
        const g = at(tt);
        if (!blocked(g.c, g.r)) return g;
      }
    }
  }
  return first;
}

// ---------- side roads bunched together ----------
// A bunch's branch: from junction at, heading dir, BUNCH_LEN pixels long, ending in a bar.
// It ends in an open bracket facing the names ([ on the right, ] on the left), where a branch collapsed
// by hand ends in a plain bar.
export function bunchBranch(at, [ux, uy], k) {
  const x = at[0] + ux * BUNCH_LEN * k, y = at[1] + uy * BUNCH_LEN * k, w = TIER_W[3] * k, H = Math.max(w * 1.5, 6 * k), A = H * 0.55;
  const p = (s, a) => `${fmt(x + s * -uy * H + a * ux)} ${fmt(y + s * ux * H + a * uy)}`;
  return {
    tip: [x, y],
    svg: `<path d="M${fmt(at[0])} ${fmt(at[1])}L${fmt(x)} ${fmt(y)}" stroke="${MINOR}" stroke-width="${w}"/>` +
      `<path d="M${p(1, A)}L${p(1, 0)}L${p(-1, 0)}L${p(-1, A)}" fill="none" stroke="${MINOR}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`,
  };
}

// Dead ends (and collapsed branches) off one road, at junctions closer together along it than maxLen,
// are drawn as one branch each side of the road. A side with just one road keeps it as it is.
//
// live: Map junction -> { leaves: [{ e, t }], carriers: [e, e] }, the junctions to consider: each has
//   side roads (line e to tip t) and exactly two lines of the road carrying on past it.
// g: how to get around the caller's graph, for junctions n and lines e:
//   pos(n) -> [x, y];  ptsFrom(e, n) -> e's drawn points starting from n;  other(e, n) -> e's other end;
//   stop(n) -> true where a walk along the road must stop (a line end, a neighborhood…);
//   next(n, e) -> the lines out of n other than e that a walk could carry on along.
// Returns { bunches: [{ j, dir, leaves, chain, gap }], plain: Set of junctions left with nothing drawn
// off them, to draw without a circle }. j: the junction the branch comes off, dir: its direction,
// gap: the shortest distance between two of the chain's junctions.
export function bunchSideRoads(live, g, maxLen) {
  const bunches = [], plain = new Set();
  // Neighbors along the road, through junctions with nothing else drawn off them.
  const links = new Map([...live.keys()].map((j) => [j, []]));
  for (const [j, v] of live) {
    for (let c of v.carriers) {
      let n = j, pts = [];
      for (let guard = 0; guard < 500; guard++) {
        const q = g.ptsFrom(c, n);
        pts = pts.length ? pts.concat(q.slice(1)) : q;
        n = g.other(c, n);
        if (live.has(n) || g.stop(n)) break;
        const next = g.next(n, c);
        if (next.length !== 1) break;
        c = next[0];
      }
      if (live.has(n) && n !== j && pathLen(pts) < maxLen) links.get(j).push({ n, pts });
    }
  }
  const seen = new Set();
  for (const j of live.keys()) {
    if (seen.has(j) || !links.get(j).length) continue;
    // Walk to one end of the chain, then along it.
    let start = j, prev = null;
    for (const guard = new Set([j]); ;) {
      const l = links.get(start).find((x) => x.n !== prev && !guard.has(x.n));
      if (!l) break;
      prev = start; start = l.n; guard.add(start);
    }
    const chain = [start], at = [0];
    let len = 0;
    for (let cur = start, back = null; ;) {
      seen.add(cur);
      const l = links.get(cur).find((x) => x.n !== back && !seen.has(x.n));
      if (!l) break;
      len += pathLen(l.pts); at.push(len);
      back = cur; cur = l.n; chain.push(cur);
    }
    if (chain.length < 2) continue;
    // Names read along the road, left to right (top to bottom for one running up and down).
    const a = g.pos(chain[0]), z = g.pos(chain[chain.length - 1]);
    if (Math.abs(z[0] - a[0]) >= Math.abs(z[1] - a[1]) ? z[0] < a[0] : z[1] < a[1]) { chain.reverse(); at.reverse(); at.forEach((d, i) => (at[i] = len - d)); }
    // Each side of the road gets its own branch, so side roads stay on the side they leave from. It
    // comes off the junction nearest the middle of theirs.
    const P = chain.map(g.pos);
    const nrm = P.map((_, i) => { const [tx, ty] = unit(P[Math.max(0, i - 1)], P[Math.min(P.length - 1, i + 1)]); return [-ty, tx]; });
    const sideOf = (l, i) => { const q = g.ptsFrom(l.e, chain[i]), d = unit(q[0], q[1]); return d[0] * nrm[i][0] + d[1] * nrm[i][1] >= 0 ? 1 : -1; };
    const gap = Math.min(...at.slice(1).map((d, i) => Math.abs(d - at[i]))), anchors = new Set(), done = new Set();
    for (const sgn of [-1, 1]) {
      const own = chain.map((n, i) => live.get(n).leaves.filter((l) => sideOf(l, i) === sgn));
      const leaves = own.flat();
      if (leaves.length < 2) continue;
      const idx = own.map((x, i) => (x.length ? i : -1)).filter((i) => i >= 0), mid = (at[idx[0]] + at[idx[idx.length - 1]]) / 2;
      // The junction it came off before, while it's still one of them (g.anchored): moving it as side
      // roads split off would take one junction's circle away and give another one a circle.
      const was = idx.find((i) => g.anchored?.(chain[i], sgn > 0 ? nrm[i] : [-nrm[i][0], -nrm[i][1]]));
      const mi = was ?? idx.reduce((b, i) => (Math.abs(at[i] - mid) < Math.abs(at[b] - mid) ? i : b));
      bunches.push({ j: chain[mi], dir: [nrm[mi][0] * sgn, nrm[mi][1] * sgn], leaves, chain, gap });
      anchors.add(chain[mi]);
      for (const l of leaves) done.add(l.e);
    }
    // Junctions whose side roads all went into a branch are just bends now, unless the road changes name there.
    for (const n of chain) {
      const v = live.get(n);
      if (!anchors.has(n) && v.leaves.every((l) => done.has(l.e)) && v.carriers[0].road === v.carriers[1].road) plain.add(n);
    }
  }
  return { bunches, plain };
}
