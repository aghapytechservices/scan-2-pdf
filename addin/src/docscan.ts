/**
 * Turns a phone photo of a page into something that looks scanned:
 * find the page, straighten it (perspective correction), and even out lighting and shadows.
 * Plain canvas code, no libraries, so the phone page stays light.
 */
import { findPage } from "./pagefind";

export type Point = { x: number; y: number };
/** Corners in order: top-left, top-right, bottom-right, bottom-left. */
export type Quad = [Point, Point, Point, Point];
export type Look = "document" | "bw" | "color" | "original";

const MAX_PHOTO_EDGE = 2400;
const MAX_PAGE_EDGE = 2200;

function canvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

const ctx2d = (c: HTMLCanvasElement) => c.getContext("2d", { willReadFrequently: true })!;

/** Loads a photo (respecting its EXIF rotation) into a canvas no larger than MAX_PHOTO_EDGE. */
export async function loadPhoto(file: Blob): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, MAX_PHOTO_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
    const c = canvas(img.naturalWidth * scale, img.naturalHeight * scale);
    const g = ctx2d(c);
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, c.width, c.height);
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function fullQuad(c: HTMLCanvasElement): Quad {
  const w = c.width, h = c.height;
  return [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }];
}

export interface Detection {
  quad: Quad;
  /** 0..1, how sure we are this is the page (see pagefind.ts). */
  confidence: number;
}

/** Finds the page in a canvas, image or video frame. Null when nothing page-like is there. */
export function findPageIn(src: HTMLCanvasElement | HTMLVideoElement | HTMLImageElement, longEdge = 360): Detection | null {
  const sw = src instanceof HTMLVideoElement ? src.videoWidth : src instanceof HTMLImageElement ? src.naturalWidth : src.width;
  const sh = src instanceof HTMLVideoElement ? src.videoHeight : src instanceof HTMLImageElement ? src.naturalHeight : src.height;
  if (!sw || !sh) return null;
  const scale = longEdge / Math.max(sw, sh);
  const w = Math.max(16, Math.round(sw * scale)), h = Math.max(16, Math.round(sh * scale));
  const small = canvas(w, h);
  const g = ctx2d(small);
  g.drawImage(src, 0, 0, w, h);
  const found = findPage(g.getImageData(0, 0, w, h).data, w, h);
  if (!found) return null;
  const quad = found.corners.map((p) => ({ x: p.x / scale, y: p.y / scale })) as Quad;
  return { quad, confidence: found.confidence };
}

/** The page's corners in a photo, or the whole photo when no page is found confidently. */
export function detectPage(photo: HTMLCanvasElement): Quad {
  const d = findPageIn(photo, 480);
  return d && d.confidence >= 0.35 ? d.quad : fullQuad(photo);
}

export function quadArea(q: Quad): number {
  let a = 0;
  for (let i = 0; i < 4; i++) {
    const p = q[i], n = q[(i + 1) % 4];
    a += p.x * n.y - n.x * p.y;
  }
  return Math.abs(a) / 2;
}

const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** Solves the 3×3 perspective transform that maps the 4 `from` points onto the 4 `to` points. */
function homography(from: Quad, to: Quad): number[] {
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = from[i], { x: u, y: v } = to[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  // Gaussian elimination with partial pivoting on the 8×9 augmented matrix
  for (let c = 0; c < 8; c++) {
    let piv = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k];
    }
  }
  const h = A.map((row, i) => row[8] / row[i]);
  return [...h, 1];
}

/** Cuts the page out along `quad` and straightens it into a rectangle. */
export function straighten(photo: HTMLCanvasElement, quad: Quad): HTMLCanvasElement {
  const [tl, tr, br, bl] = quad;
  let outW = Math.max(dist(tl, tr), dist(bl, br));
  let outH = Math.max(dist(tl, bl), dist(tr, br));
  const s = Math.min(1, MAX_PAGE_EDGE / Math.max(outW, outH));
  outW = Math.round(outW * s);
  outH = Math.round(outH * s);

  const out = canvas(outW, outH);
  const rect: Quad = [{ x: 0, y: 0 }, { x: outW, y: 0 }, { x: outW, y: outH }, { x: 0, y: outH }];
  const m = homography(rect, quad); // output pixel → photo pixel

  const sw = photo.width, sh = photo.height;
  const src = ctx2d(photo).getImageData(0, 0, sw, sh).data;
  const img = ctx2d(out).createImageData(outW, outH);
  const dst = img.data;

  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const cx = x + 0.5, cy = y + 0.5;
      const d = m[6] * cx + m[7] * cy + m[8];
      let sx = (m[0] * cx + m[1] * cy + m[2]) / d - 0.5;
      let sy = (m[3] * cx + m[4] * cy + m[5]) / d - 0.5;
      sx = Math.min(sw - 1.001, Math.max(0, sx));
      sy = Math.min(sh - 1.001, Math.max(0, sy));
      const x0 = sx | 0, y0 = sy | 0, fx = sx - x0, fy = sy - y0;
      const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
      const o = (y * outW + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const top = src[i00 + ch] + (src[i10 + ch] - src[i00 + ch]) * fx;
        const bot = src[i01 + ch] + (src[i11 + ch] - src[i01 + ch]) * fx;
        dst[o + ch] = top + (bot - top) * fy;
      }
      dst[o + 3] = 255;
    }
  }
  ctx2d(out).putImageData(img, 0, 0);
  return out;
}

/**
 * Evens out lighting: estimates the paper's brightness everywhere (text removed by taking local
 * maxima, then blurred) and divides by it, so shadows and uneven light turn white.
 * "document" also turns the page into crisp grayscale; "color" keeps the colors.
 */
export function applyLook(page: HTMLCanvasElement, look: Look): HTMLCanvasElement {
  const w = page.width, h = page.height;
  const out = canvas(w, h);
  ctx2d(out).drawImage(page, 0, 0);
  if (look === "original") return out;

  // Paper brightness map: shrink, take local max (removes ink), blur, grow back.
  const sw = Math.max(4, Math.round(w / 24)), sh = Math.max(4, Math.round(h / 24));
  const small = canvas(sw, sh);
  ctx2d(small).drawImage(page, 0, 0, sw, sh);
  const sd = ctx2d(small).getImageData(0, 0, sw, sh);
  const lum = new Float32Array(sw * sh);
  for (let i = 0; i < sw * sh; i++) lum[i] = Math.max(sd.data[i * 4], sd.data[i * 4 + 1], sd.data[i * 4 + 2]);
  let bg: Float32Array<ArrayBufferLike> = lum;
  for (let pass = 0; pass < 2; pass++) bg = maxFilter(bg, sw, sh);
  for (let pass = 0; pass < 2; pass++) bg = boxBlur(bg, sw, sh);
  for (let i = 0; i < sw * sh; i++) {
    const v = Math.max(40, Math.min(255, bg[i]));
    sd.data[i * 4] = sd.data[i * 4 + 1] = sd.data[i * 4 + 2] = v;
    sd.data[i * 4 + 3] = 255;
  }
  ctx2d(small).putImageData(sd, 0, 0);
  const light = canvas(w, h);
  const lg = ctx2d(light);
  lg.imageSmoothingQuality = "high";
  lg.drawImage(small, 0, 0, w, h);
  const L = lg.getImageData(0, 0, w, h).data;

  const img = ctx2d(out).getImageData(0, 0, w, h);
  const d = img.data;

  if (look === "document" || look === "bw") {
    // Even out the light, then sharpen (unsharp mask) so small print stays crisp.
    const g = new Float32Array(w * h);
    for (let i = 0, j = 0; i < d.length; i += 4, j++) g[j] = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) * (255 / L[i]);
    const soft = blurGray(g, w, h);
    for (let i = 0, j = 0; i < d.length; i += 4, j++) {
      const sharp = g[j] + 0.9 * (g[j] - soft[j]);
      let c: number;
      if (look === "document") {
        // Contrast curve: paper to pure white, ink darker, light marks kept readable.
        const v = Math.max(0, Math.min(255, ((sharp - 70) / (225 - 70)) * 255));
        c = 255 * Math.pow(v / 255, 1.6);
      } else {
        // Black and white: a soft threshold (a few levels of anti-aliasing keep letter edges smooth).
        const t = (sharp - 150) / 40;
        c = t <= 0 ? 0 : t >= 1 ? 255 : 255 * t * t * (3 - 2 * t);
      }
      d[i] = d[i + 1] = d[i + 2] = c;
    }
    ctx2d(out).putImageData(img, 0, 0);
    return out;
  }

  for (let i = 0; i < d.length; i += 4) {
    const k = 255 / L[i];
    {
      for (let ch = 0; ch < 3; ch++) {
        const v = Math.min(255, d[i + ch] * k * 1.04);
        d[i + ch] = 255 * Math.pow(v / 255, 1.25);
      }
    }
  }
  ctx2d(out).putImageData(img, 0, 0);
  return out;
}

/** 3×3 box blur of a grayscale image (separable). */
function blurGray(src: Float32Array, w: number, h: number): Float32Array {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const r = y * w;
    for (let x = 0; x < w; x++) {
      const a = src[r + Math.max(0, x - 1)], b = src[r + x], c = src[r + Math.min(w - 1, x + 1)];
      tmp[r + x] = (a + b + c) / 3;
    }
  }
  for (let y = 0; y < h; y++) {
    const up = Math.max(0, y - 1) * w, dn = Math.min(h - 1, y + 1) * w, r = y * w;
    for (let x = 0; x < w; x++) out[r + x] = (tmp[up + x] + tmp[r + x] + tmp[dn + x]) / 3;
  }
  return out;
}

function maxFilter(src: Float32Array<ArrayBufferLike>, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const xx = Math.min(w - 1, Math.max(0, x + dx)), yy = Math.min(h - 1, Math.max(0, y + dy));
          m = Math.max(m, src[yy * w + xx]);
        }
      out[y * w + x] = m;
    }
  return out;
}

function boxBlur(src: Float32Array<ArrayBufferLike>, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          s += src[yy * w + xx];
          n++;
        }
      out[y * w + x] = s / n;
    }
  return out;
}

export function rotate90(src: HTMLCanvasElement): HTMLCanvasElement {
  const out = canvas(src.height, src.width);
  const g = ctx2d(out);
  g.translate(out.width, 0);
  g.rotate(Math.PI / 2);
  g.drawImage(src, 0, 0);
  return out;
}

export function toJpeg(c: HTMLCanvasElement, quality = 0.82): Promise<Blob> {
  return new Promise((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't encode the page."))), "image/jpeg", quality),
  );
}
