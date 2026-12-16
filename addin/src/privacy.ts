// Finds private details in recognized page text so they can be blacked out before sending:
// Social Security numbers, card numbers, bank account and routing numbers, IBANs, dates of birth,
// and driver's license / passport numbers. Works on the text from ocr.ts; nothing leaves the computer.

import type { OcrLine, OcrResult } from "./ocr";
import type { Rect } from "./pdf";

export interface Finding extends Rect {
  kind: string;
  /** Stable key so a finding the user chose to keep isn't flagged again. */
  key: string;
}

const luhn = (digits: string) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
};

const abaRouting = (d: string) =>
  d.length === 9 &&
  (3 * (+d[0] + +d[3] + +d[6]) + 7 * (+d[1] + +d[4] + +d[7]) + (+d[2] + +d[5] + +d[8])) % 10 === 0;

const ibanValid = (raw: string) => {
  const s = raw.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const n = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const c of n) rem = (rem * 10 + Number(c)) % 97;
  }
  return rem === 1;
};

const digitsOf = (s: string) => s.replace(/\D/g, "");

interface Rule {
  kind: string;
  /** Matches the private value itself (the part blacked out). */
  value: RegExp;
  /** When set, the value only counts if this label is on the same line, or the line above. */
  label?: RegExp;
  check?: (match: string) => boolean;
}

const DATE = String.raw`(?:\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}|\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.? \d{1,2},? \d{4}|\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.? \d{4})`;

const RULES: Rule[] = [
  {
    kind: "Social Security number",
    value: /\b(?!000|666|9\d\d)\d{3}[- .]?(?!00)\d{2}[- .]?(?!0000)\d{4}\b/g,
    // Unlabeled 9-digit runs are too common (phone parts, order numbers); dashed ones are distinctive.
    check: (m) => /\d{3}[- .]\d{2}[- .]\d{4}/.test(m),
  },
  {
    kind: "Social Security number",
    value: /\b\d{9}\b/g,
    label: /\b(SSN|SS#|soc(ial)?\.? ?sec(urity)?|TIN|tax ?id)\b/i,
  },
  {
    kind: "Card number",
    value: /\b[3-6]\d{3}(?:[ -]?\d{2,4}){3,4}\b/g,
    check: (m) => {
      const d = digitsOf(m);
      return d.length >= 13 && d.length <= 19 && luhn(d);
    },
  },
  {
    kind: "Routing number",
    value: /\b\d{9}\b/g,
    label: /\b(routing|ABA|RTN|transit)\b/i,
    check: (m) => abaRouting(digitsOf(m)),
  },
  {
    kind: "Account number",
    value: /\b[A-Z0-9]?[0-9][0-9 -]{4,20}[0-9]\b/g,
    label: /\b(acc(oun)?t|acct|a\/c)\.?\s*(no|num(ber)?|#)?\b/i,
    check: (m) => digitsOf(m).length >= 6 && !new RegExp(`^${DATE}$`, "i").test(m.trim()),
  },
  {
    kind: "IBAN",
    value: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g,
    check: ibanValid,
  },
  {
    kind: "Date of birth",
    value: new RegExp(DATE, "gi"),
    label: /\b(DOB|D\.O\.B|date of birth|birth ?date|born)\b/i,
  },
  {
    kind: "License or passport number",
    value: /\b(?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{5,15}\b/g,
    label: /\b(driver'?s? ?lic(ense)?|DL ?(no|#|num)|lic(ense)? ?(no|#|num)|passport ?(no|#|num(ber)?)?)\b/i,
  },
];

/** Characters of a line's text mapped back to the word they came from. */
function charMap(line: OcrLine) {
  const owner: number[] = [];
  line.words.forEach((w, i) => {
    for (let k = 0; k < w.text.length; k++) owner.push(i);
    owner.push(-1); // the space between words
  });
  return owner;
}

/** Looks for private details on one page. */
export function findPrivate(ocr: OcrResult): Finding[] {
  const found: Finding[] = [];
  ocr.lines.forEach((line, li) => {
    const owner = charMap(line);
    const above = li > 0 ? ocr.lines[li - 1].text : "";
    for (const rule of RULES) {
      if (rule.label && !rule.label.test(line.text) && !rule.label.test(above)) continue;
      for (const m of line.text.matchAll(rule.value)) {
        if (rule.check && !rule.check(m[0])) continue;
        // Don't treat the label's own words as the value (e.g. "DL" in "DL No").
        if (rule.label && rule.label.test(m[0]) && !/\d/.test(m[0])) continue;
        const start = m.index!;
        const end = start + m[0].length;
        const idx = new Set<number>();
        for (let c = start; c < end; c++) if (owner[c] >= 0) idx.add(owner[c]);
        const words = [...idx].map((i) => line.words[i]);
        if (!words.length) continue;
        const x0 = Math.min(...words.map((w) => w.x));
        const y0 = Math.min(...words.map((w) => w.y));
        const x1 = Math.max(...words.map((w) => w.x + w.w));
        const y1 = Math.max(...words.map((w) => w.y + w.h));
        const padX = (y1 - y0) * 0.25;
        const padY = (y1 - y0) * 0.2;
        const rect = { x: x0 - padX, y: y0 - padY, w: x1 - x0 + 2 * padX, h: y1 - y0 + 2 * padY };
        const key = `${rule.kind}:${digitsOf(m[0]) || m[0]}`;
        if (found.some((f) => f.key === key && Math.abs(f.y - rect.y) < 0.005)) continue;
        found.push({ ...rect, kind: rule.kind, key });
      }
    }
  });
  return found;
}

/** True when the box is already (mostly) covered by one of the page's black boxes. */
export function isCovered(f: Rect, hide: Rect[]) {
  return hide.some((r) => {
    const ix = Math.max(0, Math.min(f.x + f.w, r.x + r.w) - Math.max(f.x, r.x));
    const iy = Math.max(0, Math.min(f.y + f.h, r.y + r.h) - Math.max(f.y, r.y));
    return ix * iy >= f.w * f.h * 0.6;
  });
}
