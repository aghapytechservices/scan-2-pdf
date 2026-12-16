// Suggests a file name and email subject from the text on the first page:
// what kind of document it is, its number, who it's from, and its date.
// "Invoice 10482 - Acme Supply - 2026-12-10.pdf" rather than "Scan_2026-12-15_2231.pdf".

import type { OcrLine, OcrResult } from "./ocr";

export interface Suggestion {
  /** File name without extension. */
  name: string;
  /** Suggested email subject. */
  subject: string;
}

const TYPES: [RegExp, string][] = [
  [/\bpro[- ]?forma invoice\b/i, "Proforma invoice"],
  [/\bcredit (memo|note)\b/i, "Credit memo"],
  [/\binvoice\b/i, "Invoice"],
  [/\bpurchase order\b|\bP\.?O\.? (no|number|#)/i, "Purchase order"],
  [/\bsales order\b/i, "Sales order"],
  [/\border confirmation\b/i, "Order confirmation"],
  [/\bquotation\b|\bquote\b/i, "Quote"],
  [/\bestimate\b/i, "Estimate"],
  [/\breceipt\b/i, "Receipt"],
  [/\bbill of lading\b|\bB\/L\b/i, "Bill of lading"],
  [/\bpacking (list|slip)\b/i, "Packing list"],
  [/\bdelivery (note|receipt|ticket)\b/i, "Delivery note"],
  [/\b(bank |account )?statement\b/i, "Statement"],
  [/\bpay ?stub\b|\bearnings statement\b|\bpay slip\b/i, "Pay stub"],
  [/\bform W-?9\b|\bW-9\b/i, "W-9"],
  [/\b1099\b/, "1099"],
  [/\bW-?2\b/, "W-2"],
  [/\bcertificate of insurance\b/i, "Certificate of insurance"],
  [/\b(lease|rental) agreement\b/i, "Lease agreement"],
  [/\bagreement\b/i, "Agreement"],
  [/\bcontract\b/i, "Contract"],
  [/\bwork order\b/i, "Work order"],
  [/\bchange order\b/i, "Change order"],
  [/\bapplication\b/i, "Application"],
  [/\bletter of\b/i, "Letter"],
];

const NUMBER =
  /\b(?:invoice|inv|order|po|p\.o\.|quote|quotation|estimate|receipt|bill|ticket|statement|contract|agreement|reference|ref)\.?\s*(?:no\.?|num(?:ber)?|#|id)?\s*[:#]?\s*([A-Z]{0,4}-?\d[A-Z0-9\-\/]{2,18})\b/i;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Dates in the text, as YYYY-MM-DD, with the line they're on. US order (month first) for 1/2/2026. */
function datesIn(text: string): string[] {
  const out: string[] = [];
  const pad = (n: number) => String(n).padStart(2, "0");
  const ok = (y: number, m: number, d: number) => y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31;
  const year = (y: number) => (y < 100 ? 2000 + y : y);
  for (const m of text.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g))
    if (ok(+m[1], +m[2], +m[3])) out.push(`${m[1]}-${pad(+m[2])}-${pad(+m[3])}`);
  for (const m of text.matchAll(/\b(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})\b/g)) {
    let [mo, d] = [+m[1], +m[2]];
    if (mo > 12 && d <= 12) [mo, d] = [d, mo];
    const y = year(+m[3]);
    if (ok(y, mo, d)) out.push(`${y}-${pad(mo)}-${pad(d)}`);
  }
  for (const m of text.matchAll(/\b([A-Za-z]{3,9})\.? (\d{1,2}),? (\d{4})\b/g)) {
    const mo = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1;
    if (mo && ok(+m[3], mo, +m[2])) out.push(`${m[3]}-${pad(mo)}-${pad(+m[2])}`);
  }
  for (const m of text.matchAll(/\b(\d{1,2}) ([A-Za-z]{3,9})\.?,? (\d{4})\b/g)) {
    const mo = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1;
    if (mo && ok(+m[3], mo, +m[1])) out.push(`${m[3]}-${pad(mo)}-${pad(+m[1])}`);
  }
  return out;
}

/** The document's own date: one labeled as a date (invoice date, date, dated) first, else the first one found. */
function pickDate(lines: OcrLine[]): string | null {
  for (const [i, l] of lines.entries()) {
    if (!/\b(date|dated|issued)\b/i.test(l.text) || /\b(due|birth|DOB|expir|ship)\w*/i.test(l.text)) continue;
    const d = datesIn(l.text)[0] ?? datesIn(lines[i + 1]?.text ?? "")[0];
    if (d) return d;
  }
  for (const l of lines) {
    if (/\b(due|birth|DOB|expir)\w*/i.test(l.text)) continue;
    const d = datesIn(l.text)[0];
    if (d) return d;
  }
  return null;
}

/**
 * Who it's from: the tallest line near the top that reads like a name
 * (mostly letters, not the document type, not an address or a date).
 */
function pickSender(lines: OcrLine[], typeWord: string | null): string | null {
  // A heading row can hold two things far apart ("ACME SUPPLY      INVOICE"): split lines at wide gaps.
  const segments: OcrLine[] = [];
  for (const l of lines) {
    let cur: OcrLine["words"] = [];
    const flush = () => {
      if (!cur.length) return;
      const x0 = Math.min(...cur.map((w) => w.x));
      const y0 = Math.min(...cur.map((w) => w.y));
      const x1 = Math.max(...cur.map((w) => w.x + w.w));
      const y1 = Math.max(...cur.map((w) => w.y + w.h));
      segments.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0, text: cur.map((w) => w.text).join(" "), words: cur });
      cur = [];
    };
    for (const w of l.words) {
      const prev = cur[cur.length - 1];
      if (prev && w.x - (prev.x + prev.w) > Math.max(prev.h, w.h) * 2.5) flush();
      cur.push(w);
    }
    flush();
  }

  const top = segments.filter((l) => l.y < 0.3);
  const candidates = top
    .filter((l) => {
      const t = l.text.trim();
      const letters = (t.match(/[A-Za-z]/g) ?? []).length;
      if (t.length < 3 || t.length > 40 || letters / t.length < 0.7) return false;
      if (typeWord && new RegExp(`^${typeWord}\\b`, "i").test(t)) return false;
      if (/\b(invoice|receipt|statement|quote|estimate|order|bill to|ship to|sold to|page \d|date|tel|phone|fax|www\.|@|street|st\.|ave|road|suite|p\.?o\.? box)\b/i.test(t))
        return false;
      const conf = l.words.reduce((n, w) => n + w.conf, 0) / l.words.length;
      return conf >= 75;
    })
    .sort((a, b) => b.h - a.h);
  const best = candidates[0];
  if (!best) return null;
  // Tallest by a clear margin, or the very first thing on the page.
  const heights = segments.map((l) => l.h).sort((a, b) => a - b);
  const median = heights[Math.floor(heights.length / 2)] ?? best.h;
  if (best.h < median * 1.25 && best !== segments[0]) return null;
  return tidy(best.text);
}

const tidy = (s: string) =>
  s
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9.)]+$/g, "")
    .replace(/\b([A-Z])([A-Z]{3,})\b/g, (_, a: string, b: string) => a + b.toLowerCase()); // ACME SUPPLY → Acme Supply

const pretty = (iso: string) =>
  new Date(iso + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export function suggestName(ocr: OcrResult): Suggestion | null {
  const lines = ocr.lines;
  if (!lines.length) return null;

  // Look for the type in the top half first (the title), then anywhere.
  const topText = lines.filter((l) => l.y < 0.5).map((l) => l.text).join("\n");
  let type: string | null = null;
  for (const text of [topText, ocr.text]) {
    for (const [re, label] of TYPES)
      if (re.test(text)) {
        type = label;
        break;
      }
    if (type) break;
  }

  let number: string | null = null;
  for (const l of lines) {
    const m = l.text.match(NUMBER);
    if (m && /\d/.test(m[1]) && !/^\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}$/.test(m[1])) {
      number = m[1].replace(/[\/]+/g, "-");
      break;
    }
  }
  if (!type) number = null; // a number alone doesn't say much

  const date = pickDate(lines);
  const sender = pickSender(lines, type);
  if (!type && !sender) return null;

  const head = [type, number].filter(Boolean).join(" ");
  const name = [head, sender, date].filter(Boolean).join(" - ").slice(0, 120);
  const subject =
    (head || "Document") + (sender ? ` from ${sender}` : "") + (date ? ` (${pretty(date)})` : "");
  return { name, subject };
}
