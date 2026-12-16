// Page helpers that work on the pixels: blank-page detection, and putting both sides of an ID card on one page.

import { loadImage } from "./pdf";

/**
 * True when a scanned page is blank (or nearly: a few specks, a little show-through from the other side).
 * Looks at a small copy, ignoring the outer 4% where feeder edges and shadows sit.
 */
export async function isBlankPage(dataUrl: string): Promise<boolean> {
  const img = await loadImage(dataUrl);
  const W = 200;
  const H = Math.max(1, Math.round((img.naturalHeight / img.naturalWidth) * W));
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0, W, H);
  const { data } = ctx.getImageData(0, 0, W, H);

  const mx = Math.round(W * 0.04);
  const my = Math.round(H * 0.04);
  const lum: number[] = [];
  for (let y = my; y < H - my; y++)
    for (let x = mx; x < W - mx; x++) {
      const i = (y * W + x) * 4;
      lum.push(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    }
  if (!lum.length) return false;
  const sorted = [...lum].sort((a, b) => a - b);
  const paper = sorted[Math.floor(sorted.length * 0.9)]; // the paper's own brightness
  if (paper < 90) return false; // a dark page isn't "blank paper"
  // Ink: clearly darker than the paper. Show-through is faint, so it stays under this.
  const ink = lum.filter((v) => v < paper - 70).length / lum.length;
  return ink < 0.0015;
}

/** Bounding box of whatever isn't the scanner's white lid: the card itself. */
async function findCard(dataUrl: string) {
  const img = await loadImage(dataUrl);
  const k = Math.min(1, 500 / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * k));
  const h = Math.max(1, Math.round(img.naturalHeight * k));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  const isCard = (x: number, y: number) => {
    const i = (y * w + x) * 4;
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
    return Math.min(r, g, b) < 215 || Math.max(r, g, b) - Math.min(r, g, b) > 28;
  };
  // A row or column belongs to the card when enough of it isn't lid-white (ignores dust and lines).
  const rows = Array.from({ length: h }, (_, y) => {
    let n = 0;
    for (let x = 0; x < w; x++) n += +isCard(x, y);
    return n / w;
  });
  const cols = Array.from({ length: w }, (_, x) => {
    let n = 0;
    for (let y = 0; y < h; y++) n += +isCard(x, y);
    return n / h;
  });
  const span = (v: number[]) => {
    const t = 0.04;
    let a = v.findIndex((n) => n > t);
    let b = v.length - 1 - [...v].reverse().findIndex((n) => n > t);
    if (a < 0) return null;
    a = Math.max(0, a - 2);
    b = Math.min(v.length - 1, b + 2);
    return [a, b];
  };
  const ys = span(rows);
  const xs = span(cols);
  if (!ys || !xs || xs[1] - xs[0] < w * 0.05 || ys[1] - ys[0] < h * 0.03) return { img, sx: 0, sy: 0, sw: img.naturalWidth, sh: img.naturalHeight };
  return { img, sx: xs[0] / k, sy: ys[0] / k, sw: (xs[1] - xs[0] + 1) / k, sh: (ys[1] - ys[0] + 1) / k };
}

/**
 * Puts the front and back of a card on one Letter page at their real size, front on top.
 * Returns a JPEG data URL sized at the scan resolution.
 */
export async function combineCardSides(front: string, back: string, dpi: number, quality: number) {
  const pageW = Math.round(8.5 * dpi);
  const pageH = Math.round(11 * dpi);
  const c = document.createElement("canvas");
  c.width = pageW;
  c.height = pageH;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, pageW, pageH);
  const margin = dpi * 0.75;
  const gap = dpi * 0.5;
  let y = margin;
  for (const side of [front, back]) {
    const { img, sx, sy, sw, sh } = await findCard(side);
    const fit = Math.min(1, (pageW - 2 * margin) / sw, (pageH - 2 * margin - gap) / 2 / sh);
    const dw = sw * fit;
    const dh = sh * fit;
    ctx.drawImage(img, sx, sy, sw, sh, (pageW - dw) / 2, y, dw, dh);
    y += dh + gap;
  }
  return { dataUrl: c.toDataURL("image/jpeg", Math.min(0.95, Math.max(0.4, quality / 100))), width: pageW, height: pageH };
}
