import {
  PDFDocument,
  PDFFont,
  PDFPage,
  StandardFonts,
  TextRenderingMode,
  beginText,
  degrees,
  endText,
  setCharacterSqueeze,
  setFontAndSize,
  setTextMatrix,
  setTextRenderingMode,
  showText,
} from "pdf-lib";
import type { PdfPageSource } from "./pdfsource";
import type { OcrResult } from "./ocr";

/** A rectangle in the page as shown upright, as fractions (0..1) of its width and height. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** An image placed on the page, such as a signature (PNG with transparency). */
export interface Stamp extends Rect {
  src: string;
  /** Clockwise quarter turns applied since it was placed (it turns with the page). */
  turn?: number;
}

export interface PageImage {
  id: string;
  /** data: URL (image/jpeg or image/png) */
  dataUrl: string;
  /** Clockwise rotation in degrees: 0, 90, 180, 270 */
  rotation: number;
  /** Scan resolution, used to size the page at its real physical size. Null for uploaded images. */
  dpi: number | null;
  width: number;
  height: number;
  /** Set for pages that came from a PDF file: merged from the original, without re-rendering. */
  pdf?: PdfPageSource;
  /** Areas blacked out. Burned into the pixels, and their words left out of the text layer. */
  hide: Rect[];
  /** Signatures placed on the page. */
  stamps: Stamp[];
  /** Text found on the page as shown upright (cleared when the page is rotated). */
  ocr?: OcrResult;
  /** Bumped on every change, so cached thumbnails know to redraw. */
  version: number;
}

export const RENDERED_PDF_DPI = 150; // pdfsource renders PDF pages at this resolution

const LETTER = { w: 612, h: 792 }; // points

function dataUrlToBytes(dataUrl: string): { bytes: Uint8Array; mime: string } {
  const [header, b64] = dataUrl.split(",", 2);
  const mime = header.slice(5, header.indexOf(";"));
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, mime };
}

const imageCache = new Map<string, Promise<HTMLImageElement>>();
export function loadImage(src: string): Promise<HTMLImageElement> {
  let p = imageCache.get(src);
  if (!p) {
    p = new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Could not read image"));
      img.src = src;
    });
    imageCache.set(src, p);
    if (imageCache.size > 400) imageCache.delete(imageCache.keys().next().value!);
  }
  return p;
}

/** Width and height of the page as shown (after rotation), in pixels. */
export const uprightSize = (p: PageImage) =>
  p.rotation % 180 ? { width: p.height, height: p.width } : { width: p.width, height: p.height };

/** True when the stored image can't be used as is (it must be turned, blacked out or signed first). */
export const needsRender = (p: PageImage) => p.rotation !== 0 || p.hide.length > 0 || p.stamps.length > 0;

/**
 * Draws the page upright with its black boxes and signatures.
 * `scale` shrinks it (1 = full size); `marks: false` leaves the boxes and signatures off (used for text recognition).
 */
export async function renderUpright(p: PageImage, scale = 1, marks = true): Promise<HTMLCanvasElement> {
  const img = await loadImage(p.dataUrl);
  const { width, height } = uprightSize(p);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff"; // PNG transparency → white
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = "high";
  ctx.save();
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((p.rotation * Math.PI) / 180);
  const dw = p.width * scale;
  const dh = p.height * scale;
  ctx.drawImage(img, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();
  if (marks) await drawMarks(ctx, p, canvas.width, canvas.height);
  return canvas;
}

export async function drawMarks(ctx: CanvasRenderingContext2D, p: PageImage, w: number, h: number) {
  for (const s of p.stamps) {
    const img = await loadImage(s.src);
    const turn = s.turn ?? 0;
    const bw = s.w * w;
    const bh = s.h * h;
    ctx.save();
    ctx.translate(s.x * w + bw / 2, s.y * h + bh / 2);
    ctx.rotate((turn * Math.PI) / 180);
    const [iw, ih] = turn % 180 ? [bh, bw] : [bw, bh];
    ctx.drawImage(img, -iw / 2, -ih / 2, iw, ih);
    ctx.restore();
  }
  ctx.fillStyle = "#000";
  for (const r of p.hide) ctx.fillRect(Math.floor(r.x * w), Math.floor(r.y * h), Math.ceil(r.w * w) + 1, Math.ceil(r.h * h) + 1);
}

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

export interface BuildOptions {
  /** JPEG quality 40–95 for pages that are re-encoded. */
  quality: number;
  /** 1 = full resolution; less shrinks pages that are re-encoded (used to fit a size limit). */
  scale?: number;
  /** Add the recognized text as an invisible layer so the PDF can be searched and copied from. */
  textLayer?: boolean;
}

/** Builds a single PDF (one image per page) and returns it as base64. */
export async function buildPdfBase64(pages: PageImage[], title: string, opts: BuildOptions = { quality: 75 }) {
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  doc.setCreator("Scan 2 PDF");
  doc.setProducer("Scan 2 PDF (pdf-lib)");
  const scale = Math.min(1, opts.scale ?? 1);
  let font: PDFFont | null = null;

  const sources = new Map<Uint8Array, PDFDocument>();

  for (const p of pages) {
    // PDF pages are copied as they are, unless something must be blacked out (then the page becomes a picture,
    // so the hidden text is really gone) or the size limit asks for smaller pages.
    if (p.pdf && p.hide.length === 0 && !p.stamps.some((s) => s.turn) && scale === 1) {
      let src = sources.get(p.pdf.bytes);
      if (!src) {
        src = await PDFDocument.load(p.pdf.bytes, { ignoreEncryption: true });
        sources.set(p.pdf.bytes, src);
      }
      const [copied] = await doc.copyPages(src, [p.pdf.index]);
      const original = copied.getRotation().angle;
      doc.addPage(copied);
      const total = (((original + p.rotation) % 360) + 360) % 360;
      if (p.rotation) copied.setRotation(degrees(total));
      for (const s of p.stamps) await stampPdfPage(doc, copied, s, total);
      continue;
    }

    const dpi = p.dpi ?? (p.pdf ? RENDERED_PDF_DPI : null);
    const { width, height } = uprightSize(p);
    let img;
    if (!needsRender(p) && scale === 1) {
      const { bytes, mime } = dataUrlToBytes(p.dataUrl);
      img = mime === "image/png" ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
    } else {
      const canvas = await renderUpright(p, scale);
      img = await doc.embedJpg(dataUrlToBytes(canvas.toDataURL("image/jpeg", jpegQuality(opts.quality))).bytes);
    }

    let w: number, h: number;
    if (dpi) {
      // True physical size: pixels / dpi * 72 points per inch
      w = (width / dpi) * 72;
      h = (height / dpi) * 72;
    } else {
      // Unknown dpi: fit inside Letter keeping aspect ratio
      const fit = Math.min(LETTER.w / width, LETTER.h / height);
      w = width * fit;
      h = height * fit;
    }

    const page = doc.addPage([w, h]);
    page.drawImage(img, { x: 0, y: 0, width: w, height: h });

    if (opts.textLayer && p.ocr?.words.length) {
      font ??= await doc.embedFont(StandardFonts.Helvetica);
      addTextLayer(page, font, p, w, h);
    }
  }

  const base64 = await doc.saveAsBase64();
  return { base64, size: Math.floor((base64.length * 3) / 4) };
}

const jpegQuality = (q: number) => Math.min(0.95, Math.max(0.3, q / 100));

/** Helvetica can only write Western characters; anything else becomes "?" (it's invisible anyway). */
function encodable(font: PDFFont, text: string) {
  const charset = font.getCharacterSet();
  let out = "";
  for (const ch of text) out += charset.includes(ch.codePointAt(0)!) ? ch : "?";
  return out;
}

/** Invisible words placed over the picture of each word, so search, select and copy work. */
function addTextLayer(page: PDFPage, font: PDFFont, p: PageImage, w: number, h: number) {
  // Register the font on the page under its own resource name.
  const key = page.node.newFontDictionary(font.name, font.ref);
  const ops = [beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];
  for (const word of p.ocr!.words) {
    if (p.hide.some((r) => overlaps(r, word))) continue; // blacked-out words stay out of the text
    const text = encodable(font, word.text);
    if (!text.trim()) continue;
    const size = Math.max(1, word.h * h * 0.92);
    const natural = font.widthOfTextAtSize(text, size);
    const target = word.w * w;
    const x = word.x * w;
    const y = h - (word.y + word.h) * h + word.h * h * 0.2; // baseline a little above the box bottom
    ops.push(
      setFontAndSize(key, size),
      setCharacterSqueeze(natural > 0 ? Math.max(10, Math.min(400, (target / natural) * 100)) : 100),
      setTextMatrix(1, 0, 0, 1, x, y),
      showText(font.encodeText(text + " ")),
    );
  }
  ops.push(endText());
  page.pushOperators(...ops);
}

/**
 * Draws a signature on a copied PDF page. Positions are given on the page as shown, so they're mapped
 * back through the page's rotation (`total`, clockwise degrees) to the page's own coordinates.
 */
async function stampPdfPage(doc: PDFDocument, page: PDFPage, s: Stamp, total: number) {
  const { bytes, mime } = dataUrlToBytes(s.src);
  const img = mime === "image/png" ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  const box = page.getCropBox();
  const { x: ox, y: oy, width: pw, height: ph } = box;
  const quarter = total % 180 !== 0;
  const shownW = quarter ? ph : pw;
  const shownH = quarter ? pw : ph;
  // The stamp's bottom-left corner as shown → page coordinates.
  const u = s.x;
  const v = s.y + s.h;
  let x: number, y: number;
  switch (total) {
    case 90:
      x = v * pw;
      y = u * ph;
      break;
    case 180:
      x = (1 - u) * pw;
      y = v * ph;
      break;
    case 270:
      x = (1 - v) * pw;
      y = (1 - u) * ph;
      break;
    default:
      x = u * pw;
      y = (1 - v) * ph;
  }
  page.drawImage(img, { x: ox + x, y: oy + y, width: s.w * shownW, height: s.h * shownH, rotate: degrees(total) });
}

/**
 * Returns the page as a base64 JPEG, upright, with black boxes and signatures applied
 * (so it shows the right way up in every viewer). Untouched JPEG scans are passed through as they are.
 */
export async function pageToJpegBase64(p: PageImage, quality: number, scale = 1): Promise<string> {
  const [header, b64] = p.dataUrl.split(",", 2);
  if (!needsRender(p) && scale === 1 && header.includes("image/jpeg")) return b64;
  const canvas = await renderUpright(p, Math.min(1, scale));
  return canvas.toDataURL("image/jpeg", jpegQuality(quality)).split(",", 2)[1];
}
