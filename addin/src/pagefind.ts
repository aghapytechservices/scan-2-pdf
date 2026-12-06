/**
 * Finds a sheet of paper in a small photo (raw RGBA pixels, ~360 px on the long side).
 * No DOM here, so it runs the same in the browser and in tests.
 *
 * Two independent ways to find the page, the most convincing one wins:
 *  - brightness: paper is the largest bright, low-color area (works on dark desks);
 *  - edges: the page's outline encloses an area that isn't reachable from the photo's border without
 *    crossing an edge (works on light desks, where brightness alone can't tell paper from desk).
 * The region's convex hull gives four rough corners; then a straight line is fitted along each side
 * and the corners are re-computed as the lines' intersections, which is much more precise.
 */

export type Pt = { x: number; y: number };
export type Corners = [Pt, Pt, Pt, Pt]; // top-left, top-right, bottom-right, bottom-left

export interface Found {
  corners: Corners;
  /** 0..1: how page-like the result is (fill, angles, size). Above ~0.6 is a confident find. */
  confidence: number;
  method: "edges" | "brightness";
}

export function findPage(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number): Found | null {
  const n = w * h;
  const lum = new Float32Array(n);
  const paper = new Uint8Array(n); // brightness minus a colorfulness penalty
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    lum[i] = l;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    paper[i] = Math.max(0, Math.min(255, Math.round(l - sat * 0.6)));
  }

  const smooth = blur3(lum, w, h);
  const mag = sobel(smooth, w, h); // lightly smoothed: used to snap the sides onto the real edge
  const candidates: Found[] = [];
  const bright = regionByBrightness(paper, w, h);
  if (bright) {
    const f = fitRegion(bright, w, h, "brightness", mag);
    if (f) candidates.push(f);
  }
  const enclosed = regionByEdges(blur3(smooth, w, h), w, h);
  if (enclosed) {
    const f = fitRegion(enclosed, w, h, "edges", mag);
    if (f) candidates.push(f);
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.confidence - a.confidence);
  return candidates[0];
}

// ---------------------------------------------------------------- regions

/** Largest bright region (Otsu threshold), closed so printed text doesn't cut holes in it. */
function regionByBrightness(paper: Uint8Array, w: number, h: number): Uint8Array | null {
  const hist = new Uint32Array(256);
  for (const v of paper) hist[v]++;
  const t = otsu(hist, w * h);
  let mask: Uint8Array = new Uint8Array(w * h);
  for (let i = 0; i < mask.length; i++) mask[i] = paper[i] > t ? 1 : 0;
  mask = erode(dilate(mask, w, h, 2), w, h, 2);
  const region = largestComponent(mask, w, h);
  return region && fillHoles(region, w, h);
}

/**
 * Edges (Sobel) → slightly thickened → flood fill from the border over non-edge pixels.
 * Whatever the flood can't reach is enclosed by an outline: the largest such area is the page.
 */
function regionByEdges(l: Float32Array, w: number, h: number): Uint8Array | null {
  const mag = new Float32Array(w * h);
  const values: number[] = [];
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = l[i - w + 1] + 2 * l[i + 1] + l[i + w + 1] - l[i - w - 1] - 2 * l[i - 1] - l[i + w - 1];
      const gy = l[i + w - 1] + 2 * l[i + w] + l[i + w + 1] - l[i - w - 1] - 2 * l[i - w] - l[i - w + 1];
      mag[i] = Math.hypot(gx, gy);
      if ((x + y) % 3 === 0) values.push(mag[i]);
    }
  values.sort((a, b) => a - b);
  // Edge threshold: well above the noise floor, but low enough to catch a faint paper-on-white-desk edge.
  const p90 = values[Math.floor(values.length * 0.9)] ?? 0;
  // Capped, so strong text edges can't push the threshold above a faint paper-on-light-desk border.
  const thr = Math.max(8, Math.min(p90 * 0.6, 28));
  let edge: Uint8Array = new Uint8Array(w * h);
  for (let i = 0; i < edge.length; i++) edge[i] = mag[i] > thr ? 1 : 0;
  edge = dilate(edge, w, h, 1);

  // Flood from every border pixel that isn't an edge.
  const outside = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let top = 0;
  const push = (i: number) => { if (!edge[i] && !outside[i]) { outside[i] = 1; stack[top++] = i; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (top) {
    const i = stack[--top];
    const x = i % w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < w * (h - 1)) push(i + w);
  }
  const inside = new Uint8Array(w * h);
  // Inside = enclosed and not itself an edge, so a dense block of text (all edges) doesn't count as a shape.
  for (let i = 0; i < inside.length; i++) inside[i] = outside[i] || edge[i] ? 0 : 1;
  const region = largestComponent(erode(inside, w, h, 1), w, h);
  return region && fillHoles(region, w, h); // the text block inside the page is a hole: it's still page
}

// ---------------------------------------------------------------- fitting

function fitRegion(region: Uint8Array, w: number, h: number, method: Found["method"], mag: Float32Array): Found | null {
  let area = 0;
  const boundary: Pt[] = [];
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!region[i]) continue;
      area++;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || !region[i - 1] || !region[i + 1] || !region[i - w] || !region[i + w])
        boundary.push({ x: x + 0.5, y: y + 0.5 });
    }
  const imgArea = w * h;
  if (area < imgArea * 0.08 || boundary.length < 20) return null;

  let hull = convexHull(boundary);
  if (hull.length < 4) return null;
  if (hull.length > 80) hull = simplifyClosed(hull, 0.5);
  const rough = maxAreaQuad(hull);
  if (!rough) return null;

  const refined = refineByLines(rough, boundary, w, h, mag) ?? rough;
  const corners = orderCorners(refined);
  return { corners, confidence: score(corners, area, w, h), method };
}

/** How page-like: the region fills the quad, the angles are plausible, it's a sensible size. */
function score(c: Corners, regionArea: number, w: number, h: number): number {
  const qa = polyArea(c);
  if (qa <= 0) return 0;
  const imgArea = w * h;
  const sizeRatio = qa / imgArea;
  if (sizeRatio < 0.1) return 0;
  const fill = Math.min(1, regionArea / qa);
  const fillScore = clamp01((fill - 0.8) / 0.15);

  let angleScore = 1;
  for (let i = 0; i < 4; i++) {
    const a = c[(i + 3) % 4], b = c[i], d = c[(i + 1) % 4];
    const v1 = { x: a.x - b.x, y: a.y - b.y }, v2 = { x: d.x - b.x, y: d.y - b.y };
    const cos = (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y) || 1);
    const deg = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
    angleScore = Math.min(angleScore, clamp01(1 - (Math.abs(deg - 90) - 25) / 20));
  }
  // Opposite sides should be of similar length (strong perspective is unusual for a page shot).
  const s = [0, 1, 2, 3].map((i) => dist(c[i], c[(i + 1) % 4]));
  const sideScore = clamp01((Math.min(s[0] / s[2], s[2] / s[0], s[1] / s[3], s[3] / s[1]) - 0.25) / 0.2);
  // The whole photo isn't a find; nor is a page filling all of it (that's "use whole photo").
  const sizeScore = sizeRatio > 0.97 ? 0 : clamp01((sizeRatio - 0.1) / 0.1);
  // Corners glued to the photo's border usually mean the page runs off the edge.
  const m = Math.max(w, h) * 0.01;
  const onBorder = c.filter((p) => p.x <= m || p.y <= m || p.x >= w - m || p.y >= h - m).length;
  // Each corner on the border lowers confidence: a cut-off page shouldn't be auto-captured.
  const borderScore = [1, 0.45, 0.3, 0.2, 0.1][onBorder];

  return Math.round(fillScore * angleScore * sideScore * sizeScore * borderScore * 100) / 100;
}

/** Fits a line to the boundary points along each side and intersects neighbouring lines. */
function refineByLines(q: Pt[], boundary: Pt[], w: number, h: number, mag: Float32Array): Pt[] | null {
  const diag = Math.hypot(w, h);
  const band = Math.max(2, diag * 0.025);
  const lines: { p: Pt; d: Pt }[] = [];
  for (let s = 0; s < 4; s++) {
    const a = q[s], b = q[(s + 1) % 4];
    const len = dist(a, b);
    if (len < 4) return null;
    const ux = (b.x - a.x) / len, uy = (b.y - a.y) / len;
    const pts: Pt[] = [];
    for (const p of boundary) {
      const t = (p.x - a.x) * ux + (p.y - a.y) * uy;
      if (t < len * 0.1 || t > len * 0.9) continue; // skip the corners themselves (often rounded / noisy)
      const off = Math.abs(-(p.x - a.x) * uy + (p.y - a.y) * ux);
      if (off <= band) pts.push(p);
    }
    if (pts.length < 6) return null;
    lines.push(snapToEdge(fitLine(pts), a, b, q, mag, w, h));
  }
  const out: Pt[] = [];
  for (let i = 0; i < 4; i++) {
    const p = intersect(lines[(i + 3) % 4], lines[i]);
    if (!p || dist(p, q[i]) > diag * 0.06) return null;
    out.push(p);
  }
  return out;
}

/**
 * Slides a fitted side line along its normal (±4 px) to where the image gradient is strongest, using the
 * median over ~24 samples along the side. Regions found by thresholds and morphology sit a pixel or two
 * inside the real paper edge; this puts the side on the edge itself.
 */
function snapToEdge(line: { p: Pt; d: Pt }, a: Pt, b: Pt, quad: Pt[], mag: Float32Array, w: number, h: number) {
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) / 4, cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) / 4;
  let nx = -line.d.y, ny = line.d.x;
  if ((line.p.x - cx) * nx + (line.p.y - cy) * ny < 0) { nx = -nx; ny = -ny; } // point outward
  const len = dist(a, b), ux = (b.x - a.x) / len, uy = (b.y - a.y) / len;
  const offsets: number[] = [];
  for (let k = 0; k < 24; k++) {
    const t = len * (0.15 + (0.7 * k) / 23);
    // the point on the fitted line closest to this position along the side
    const sx = a.x + ux * t, sy = a.y + uy * t;
    const along = (sx - line.p.x) * line.d.x + (sy - line.p.y) * line.d.y;
    const bx = line.p.x + line.d.x * along, by = line.p.y + line.d.y * along;
    let best = -1, bestO = 0;
    for (let o = -4; o <= 4; o += 0.5) {
      const v = sample(mag, w, h, bx + nx * o, by + ny * o);
      if (v > best) { best = v; bestO = o; }
    }
    if (best > 6) offsets.push(bestO);
  }
  if (offsets.length < 8) return line;
  offsets.sort((x, y) => x - y);
  const m = offsets[offsets.length >> 1];
  return { p: { x: line.p.x + nx * m, y: line.p.y + ny * m }, d: line.d };
}

function sample(m: Float32Array, w: number, h: number, x: number, y: number): number {
  x -= 0.5; y -= 0.5; // pixel centres
  if (x < 0 || y < 0 || x >= w - 1 || y >= h - 1) return 0;
  const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0;
  return (m[i] * (1 - fx) + m[i + 1] * fx) * (1 - fy) + (m[i + w] * (1 - fx) + m[i + w + 1] * fx) * fy;
}

function sobel(l: Float32Array, w: number, h: number): Float32Array {
  const mag = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = l[i - w + 1] + 2 * l[i + 1] + l[i + w + 1] - l[i - w - 1] - 2 * l[i - 1] - l[i + w - 1];
      const gy = l[i + w - 1] + 2 * l[i + w] + l[i + w + 1] - l[i - w - 1] - 2 * l[i - w] - l[i - w + 1];
      mag[i] = Math.hypot(gx, gy);
    }
  return mag;
}

// ---------------------------------------------------------------- geometry helpers

function convexHull(points: Pt[]): Pt[] {
  const pts = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Pt[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

/** Drops hull points that sit almost on the line between their neighbours. */
function simplifyClosed(poly: Pt[], tolerance: number): Pt[] {
  let pts = poly;
  for (let tol = tolerance; pts.length > 60; tol *= 1.6) {
    const keep: Pt[] = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[(i + pts.length - 1) % pts.length], p = pts[i], b = pts[(i + 1) % pts.length];
      const len = dist(a, b) || 1;
      const off = Math.abs((b.x - a.x) * (a.y - p.y) - (a.x - p.x) * (b.y - a.y)) / len;
      if (off > tol) keep.push(p);
    }
    if (keep.length < 4) break;
    pts = keep;
  }
  return pts;
}

/** The largest-area quadrilateral with corners on the (convex) hull. O(n³), n ≤ ~80. */
function maxAreaQuad(hull: Pt[]): Pt[] | null {
  const n = hull.length;
  if (n < 4) return null;
  const tri = (a: Pt, b: Pt, c: Pt) => Math.abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)) / 2;
  let best = -1, bi = 0, bj = 0, bk = 0, bl = 0;
  for (let i = 0; i < n; i++)
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      let a1 = -1, k1 = -1;
      for (let k = i + 1; k < j; k++) { const t = tri(hull[i], hull[j], hull[k]); if (t > a1) { a1 = t; k1 = k; } }
      let a2 = -1, l1 = -1;
      for (let l = j + 1; l < n + i; l++) { const t = tri(hull[i], hull[j], hull[l % n]); if (t > a2) { a2 = t; l1 = l % n; } }
      if (k1 < 0 || l1 < 0) continue;
      if (a1 + a2 > best) { best = a1 + a2; bi = i; bk = k1; bj = j; bl = l1; }
    }
  return best > 0 ? [hull[bi], hull[bk], hull[bj], hull[bl]] : null;
}

/** Orders four points as top-left, top-right, bottom-right, bottom-left (clockwise on screen). */
export function orderCorners(p: Pt[]): Corners {
  const cx = (p[0].x + p[1].x + p[2].x + p[3].x) / 4, cy = (p[0].y + p[1].y + p[2].y + p[3].y) / 4;
  const sorted = p.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  // atan2 order is clockwise on screen starting from the left; start at the smallest x+y.
  let start = 0;
  for (let i = 1; i < 4; i++) if (sorted[i].x + sorted[i].y < sorted[start].x + sorted[start].y) start = i;
  return [0, 1, 2, 3].map((i) => sorted[(start + i) % 4]) as Corners;
}

function fitLine(pts: Pt[]): { p: Pt; d: Pt } {
  let mx = 0, my = 0;
  for (const p of pts) { mx += p.x; my += p.y; }
  mx /= pts.length; my /= pts.length;
  let sxx = 0, sxy = 0, syy = 0;
  for (const p of pts) {
    const dx = p.x - mx, dy = p.y - my;
    sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
  }
  const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy); // principal direction
  return { p: { x: mx, y: my }, d: { x: Math.cos(angle), y: Math.sin(angle) } };
}

function intersect(l1: { p: Pt; d: Pt }, l2: { p: Pt; d: Pt }): Pt | null {
  const den = l1.d.x * l2.d.y - l1.d.y * l2.d.x;
  if (Math.abs(den) < 1e-6) return null;
  const t = ((l2.p.x - l1.p.x) * l2.d.y - (l2.p.y - l1.p.y) * l2.d.x) / den;
  return { x: l1.p.x + t * l1.d.x, y: l1.p.y + t * l1.d.y };
}

export function polyArea(c: Pt[]): number {
  let a = 0;
  for (let i = 0; i < c.length; i++) {
    const p = c[i], q = c[(i + 1) % c.length];
    a += p.x * q.y - q.x * p.y;
  }
  return Math.abs(a) / 2;
}

const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

// ---------------------------------------------------------------- pixel helpers

function otsu(hist: Uint32Array, total: number): number {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const between = wB * wF * (sumB / wB - (sum - sumB) / wF) ** 2;
    if (between > best) { best = between; t = i; }
  }
  return t;
}

function blur3(src: Float32Array, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let s = 0, c = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          s += src[yy * w + xx]; c++;
        }
      }
      out[y * w + x] = s / c;
    }
  return out;
}

/** Square dilation/erosion with radius r, done as two 1-D passes. */
function dilate(m: Uint8Array, w: number, h: number, r: number): Uint8Array { return pass(pass(m, w, h, r, true, true), w, h, r, true, false); }
function erode(m: Uint8Array, w: number, h: number, r: number): Uint8Array { return pass(pass(m, w, h, r, false, true), w, h, r, false, false); }
function pass(m: Uint8Array, w: number, h: number, r: number, isDilate: boolean, horizontal: boolean): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let v = isDilate ? 0 : 1;
      for (let k = -r; k <= r; k++) {
        const xx = horizontal ? x + k : x, yy = horizontal ? y : y + k;
        const s = xx < 0 || yy < 0 || xx >= w || yy >= h ? (isDilate ? 0 : 1) : m[yy * w + xx];
        if (isDilate ? s : !s) { v = isDilate ? 1 : 0; break; }
      }
      out[y * w + x] = v;
    }
  return out;
}

/** Adds every area the region surrounds (anything not reachable from the photo's border around it). */
function fillHoles(region: Uint8Array, w: number, h: number): Uint8Array {
  const reach = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let top = 0;
  const push = (i: number) => { if (!region[i] && !reach[i]) { reach[i] = 1; stack[top++] = i; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (top) {
    const i = stack[--top];
    const x = i % w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < w * (h - 1)) push(i + w);
  }
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = reach[i] ? 0 : 1;
  return out;
}

function largestComponent(mask: Uint8Array, w: number, h: number): Uint8Array | null {
  const label = new Int32Array(w * h).fill(-1);
  const stack = new Int32Array(w * h);
  let best = 0, bestId = -1;
  for (let s = 0, id = 0; s < w * h; s++) {
    if (!mask[s] || label[s] >= 0) continue;
    let top = 0, size = 0;
    stack[top++] = s;
    label[s] = id;
    while (top) {
      const i = stack[--top];
      size++;
      const x = i % w;
      if (x > 0 && mask[i - 1] && label[i - 1] < 0) { label[i - 1] = id; stack[top++] = i - 1; }
      if (x < w - 1 && mask[i + 1] && label[i + 1] < 0) { label[i + 1] = id; stack[top++] = i + 1; }
      if (i >= w && mask[i - w] && label[i - w] < 0) { label[i - w] = id; stack[top++] = i - w; }
      if (i < w * (h - 1) && mask[i + w] && label[i + w] < 0) { label[i + w] = id; stack[top++] = i + w; }
    }
    if (size > best) { best = size; bestId = id; }
    id++;
  }
  if (bestId < 0) return null;
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = label[i] === bestId ? 1 : 0;
  return out;
}
