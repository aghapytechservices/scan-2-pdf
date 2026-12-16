// Text recognition (OCR), done entirely in the browser with tesseract.js.
// The engine and English data are served from this site (/ocr/, see vite.config.ts), loaded only when
// first needed, and kept by the browser afterwards. No page image is ever sent anywhere.

import type { Rect } from "./pdf";

export interface OcrWord extends Rect {
  text: string;
  /** 0–100 */
  conf: number;
  /** Index of the line the word is on (words of a line are consecutive). */
  line: number;
}

export interface OcrLine extends Rect {
  text: string;
  words: OcrWord[];
}

export interface OcrResult {
  words: OcrWord[];
  lines: OcrLine[];
  text: string;
}

type TesseractWorker = Awaited<ReturnType<typeof import("tesseract.js")["createWorker"]>>;

let workerPromise: Promise<TesseractWorker> | null = null;
let queue: Promise<unknown> = Promise.resolve();

function getWorker() {
  workerPromise ??= (async () => {
    const T = await import("tesseract.js");
    const base = new URL("/ocr/", location.href).href;
    return T.createWorker("eng", T.OEM.LSTM_ONLY, {
      workerPath: base + "worker.min.js",
      corePath: base.slice(0, -1),
      langPath: base.slice(0, -1),
      gzip: true,
      workerBlobURL: false,
    });
  })().catch((err) => {
    workerPromise = null;
    throw err;
  });
  return workerPromise;
}

/** Longest side sent to the engine. Bigger is slower without reading better. */
const MAX_SIDE = 3300;

/**
 * Reads the text on a picture of a page. Jobs run one at a time.
 * Boxes come back as fractions of the picture's size.
 */
export function recognize(canvas: HTMLCanvasElement): Promise<OcrResult> {
  const job = queue.then(async () => {
    let src = canvas;
    const longSide = Math.max(canvas.width, canvas.height);
    if (longSide > MAX_SIDE) {
      const k = MAX_SIDE / longSide;
      src = document.createElement("canvas");
      src.width = Math.round(canvas.width * k);
      src.height = Math.round(canvas.height * k);
      src.getContext("2d")!.drawImage(canvas, 0, 0, src.width, src.height);
    }
    const worker = await getWorker();
    const { data } = await worker.recognize(src, {}, { blocks: true, text: true });
    return toResult(data as unknown as RawPage, src.width, src.height);
  });
  queue = job.catch(() => undefined);
  return job;
}

interface RawBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
interface RawWord {
  text: string;
  confidence: number;
  bbox: RawBox;
}
interface RawPage {
  text: string;
  blocks: { paragraphs: { lines: { text: string; bbox: RawBox; words: RawWord[] }[] }[] }[] | null;
}

function toResult(data: RawPage, w: number, h: number): OcrResult {
  const box = (b: RawBox): Rect => ({ x: b.x0 / w, y: b.y0 / h, w: (b.x1 - b.x0) / w, h: (b.y1 - b.y0) / h });
  const words: OcrWord[] = [];
  const lines: OcrLine[] = [];
  for (const block of data.blocks ?? [])
    for (const para of block.paragraphs)
      for (const line of para.lines) {
        const lineWords: OcrWord[] = [];
        for (const word of line.words) {
          const text = word.text.trim();
          if (!text) continue;
          lineWords.push({ ...box(word.bbox), text, conf: word.confidence, line: lines.length });
        }
        if (!lineWords.length) continue;
        words.push(...lineWords);
        lines.push({ ...box(line.bbox), text: lineWords.map((x) => x.text).join(" "), words: lineWords });
      }
  return { words, lines, text: lines.map((l) => l.text).join("\n") };
}
