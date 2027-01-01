import "./styles.css";
import { BridgeError, BridgeUnreachableError, ScanBridge, type ColorMode, type PageSize, type ScanSource } from "./bridge";
import { buildPdfBase64, needsRender, pageToJpegBase64, renderUpright, type PageImage, type Rect } from "./pdf";
import { initFeedback, recordSuccessfulAttach, setBridgeEdition } from "./feedback";
import { initPhonePanel } from "./phonepanel";
import { PdfReadError, readPdf, type PdfPageSource } from "./pdfsource";
import { recognize } from "./ocr";
import { findPrivate, isCovered, type Finding } from "./privacy";
import { suggestName, type Suggestion } from "./smartname";
import { combineCardSides, isBlankPage } from "./pagetools";
import { createMarkup } from "./markup";
import { createSignaturePad } from "./sigpad";
import { MAX_LINK_FILE_BYTES, replyLink } from "./replylink";

const DEFAULT_BRIDGE_URL = "http://127.0.0.1:52801";
const SETTINGS_KEY = "scan2pdf-settings";
const PRESETS_KEY = "scan2pdf-presets";
const SIGNATURE_KEY = "scan2pdf-signature";
const WARN_SIZE_BYTES = 20 * 1024 * 1024;

// ---------- DOM ----------
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = {
  statusDot: $<HTMLSpanElement>("statusDot"),
  statusText: $<HTMLSpanElement>("statusText"),
  retryBtn: $<HTMLButtonElement>("retryBtn"),
  bridgeHelp: $<HTMLDivElement>("bridgeHelp"),
  preset: $<HTMLSelectElement>("preset"),
  scanner: $<HTMLSelectElement>("scanner"),
  source: $<HTMLSelectElement>("source"),
  color: $<HTMLSelectElement>("color"),
  dpi: $<HTMLSelectElement>("dpi"),
  pageSize: $<HTMLSelectElement>("pageSize"),
  scanBtn: $<HTMLButtonElement>("scanBtn"),
  stopBtn: $<HTMLButtonElement>("stopBtn"),
  fileInput: $<HTMLInputElement>("fileInput"),
  fileLabel: $<HTMLLabelElement>("fileLabel"),
  scanControls: $<HTMLDivElement>("scanControls"),
  macHelp: $<HTMLDivElement>("macHelp"),
  dropHint: $<HTMLDivElement>("dropHint"),
  pages: $<HTMLUListElement>("pages"),
  pageCount: $<HTMLSpanElement>("pageCount"),
  emptyHint: $<HTMLParagraphElement>("emptyHint"),
  clearBtn: $<HTMLButtonElement>("clearBtn"),
  fileName: $<HTMLInputElement>("fileName"),
  attachBtn: $<HTMLButtonElement>("attachBtn"),
  replyRow: $<HTMLDivElement>("replyRow"),
  replyBtn: $<HTMLButtonElement>("replyBtn"),
  replyLabel: $<HTMLSpanElement>("replyLabel"),
  replyAllBtn: $<HTMLButtonElement>("replyAllBtn"),
  message: $<HTMLDivElement>("message"),
  bridgeUrl: $<HTMLInputElement>("bridgeUrl"),
  quality: $<HTMLInputElement>("quality"),
  qualityValue: $<HTMLSpanElement>("qualityValue"),
  fileExt: $<HTMLSpanElement>("fileExt"),
  attachLabel: $<HTMLSpanElement>("attachLabel"),
  year: $<HTMLSpanElement>("year"),
  optOcr: $<HTMLInputElement>("optOcr"),
  optPrivacy: $<HTMLInputElement>("optPrivacy"),
  optName: $<HTMLInputElement>("optName"),
  optBlank: $<HTMLInputElement>("optBlank"),
  optSize: $<HTMLSelectElement>("optSize"),
  optionsSummary: $<HTMLSpanElement>("optionsSummary"),
  nameHint: $<HTMLParagraphElement>("nameHint"),
  nameHintText: $<HTMLSpanElement>("nameHintText"),
  nameUse: $<HTMLButtonElement>("nameUse"),
  nameDismiss: $<HTMLButtonElement>("nameDismiss"),
  preview: $<HTMLDivElement>("preview"),
  previewTitle: $<HTMLSpanElement>("previewTitle"),
  previewImg: $<HTMLImageElement>("previewImg"),
  previewInfo: $<HTMLParagraphElement>("previewInfo"),
  previewPrev: $<HTMLButtonElement>("previewPrev"),
  previewNext: $<HTMLButtonElement>("previewNext"),
  previewRotate: $<HTMLButtonElement>("previewRotate"),
  previewDelete: $<HTMLButtonElement>("previewDelete"),
  previewClose: $<HTMLButtonElement>("previewClose"),
  markLayer: $<HTMLDivElement>("markLayer"),
  toolHide: $<HTMLButtonElement>("toolHide"),
  toolFind: $<HTMLButtonElement>("toolFind"),
  toolSign: $<HTMLButtonElement>("toolSign"),
  toolCard: $<HTMLButtonElement>("toolCard"),
  sigDialog: $<HTMLDivElement>("sigDialog"),
  sigCanvas: $<HTMLCanvasElement>("sigCanvas"),
  sigClear: $<HTMLButtonElement>("sigClear"),
  sigCancel: $<HTMLButtonElement>("sigCancel"),
  sigOk: $<HTMLButtonElement>("sigOk"),
  privDialog: $<HTMLDivElement>("privDialog"),
  privList: $<HTMLUListElement>("privList"),
  privHide: $<HTMLButtonElement>("privHide"),
  privReview: $<HTMLButtonElement>("privReview"),
  privKeep: $<HTMLButtonElement>("privKeep"),
};

type OutputFormat = "pdf" | "jpeg";
type UiSource = ScanSource | "flip" | "idcard";
const formatRadios = () => Array.from(document.querySelectorAll<HTMLInputElement>('input[name="format"]'));
const getFormat = (): OutputFormat => (formatRadios().find((r) => r.checked)?.value as OutputFormat) ?? "pdf";

// ---------- State ----------
let pages: PageImage[] = [];
let bridgeOnline = false;
let busy = false;
let bridgeCanStop = false; // bridge 1.6.3+ can stop a scan in progress
/** Read mode: the panel was opened on a received email, so the scan goes into a reply. */
let readMode = false;

/** Two-step scans: the stack's fronts waiting for its backs, or a card's front waiting for its back. */
let pending: { kind: "flip"; fronts: string[]; dpi: number } | { kind: "idcard"; front: string; dpi: number } | null = null;

/** Private details the user chose to leave visible, per page. */
const keptVisible = new WeakMap<PageImage, Set<string>>();

interface Settings {
  bridgeUrl: string;
  scannerId: string | null;
  source: UiSource;
  color: ColorMode;
  dpi: number;
  pageSize: PageSize;
  quality: number;
  format: OutputFormat;
  ocr: boolean;
  privacy: boolean;
  smartName: boolean;
  removeBlank: boolean;
  sizeMb: number;
}

const DEFAULTS: Settings = {
  bridgeUrl: DEFAULT_BRIDGE_URL,
  scannerId: null,
  source: "flatbed",
  color: "color",
  dpi: 200,
  pageSize: "letter",
  quality: 75,
  format: "pdf",
  ocr: true,
  privacy: true,
  smartName: true,
  removeBlank: true,
  sizeMb: 10,
};

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? { ...DEFAULTS, ...JSON.parse(raw) } : { ...DEFAULTS };
  } catch {
    return { ...DEFAULTS };
  }
}

function currentSettings(): Settings {
  return {
    bridgeUrl: el.bridgeUrl.value.trim() || DEFAULT_BRIDGE_URL,
    scannerId: el.scanner.value || null,
    source: el.source.value as UiSource,
    color: el.color.value as ColorMode,
    dpi: Number(el.dpi.value),
    pageSize: el.pageSize.value as PageSize,
    quality: Number(el.quality.value),
    format: getFormat(),
    ocr: el.optOcr.checked,
    privacy: el.optPrivacy.checked,
    smartName: el.optName.checked,
    removeBlank: el.optBlank.checked,
    sizeMb: Number(el.optSize.value),
  };
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(currentSettings()));
  } catch {
    /* storage unavailable — settings just won't persist */
  }
}

function applySettings(s: Partial<Settings>) {
  if (s.source) el.source.value = s.source;
  if (s.color) el.color.value = s.color;
  if (s.dpi) el.dpi.value = String(s.dpi);
  if (s.pageSize) el.pageSize.value = s.pageSize;
  if (s.quality) {
    el.quality.value = String(s.quality);
    el.qualityValue.textContent = String(s.quality);
  }
  if (s.format) for (const r of formatRadios()) r.checked = r.value === s.format;
  if (s.ocr !== undefined) el.optOcr.checked = s.ocr;
  if (s.privacy !== undefined) el.optPrivacy.checked = s.privacy;
  if (s.smartName !== undefined) el.optName.checked = s.smartName;
  if (s.removeBlank !== undefined) el.optBlank.checked = s.removeBlank;
  if (s.sizeMb !== undefined) el.optSize.value = String(s.sizeMb);
  refreshOptionsSummary();
  refreshFormatUi();
}

const settings = loadSettings();
const bridge = new ScanBridge(settings.bridgeUrl);

// ---------- Presets ----------
type PresetValues = Omit<Settings, "bridgeUrl" | "scannerId">;
interface Preset {
  id: string;
  name: string;
  values: Partial<PresetValues>;
  builtIn?: boolean;
}

const BUILT_IN_PRESETS: Preset[] = [
  { id: "documents", name: "Documents: grayscale, searchable", builtIn: true, values: { source: "flatbed", color: "gray", dpi: 200, format: "pdf", ocr: true, quality: 70 } },
  { id: "feeder", name: "Feeder stack: 2-sided, skip blanks", builtIn: true, values: { source: "duplex", color: "gray", dpi: 200, format: "pdf", ocr: true, removeBlank: true } },
  { id: "receipts", name: "Receipts: small file", builtIn: true, values: { source: "flatbed", color: "gray", dpi: 150, quality: 60, format: "pdf", sizeMb: 2 } },
  { id: "color", name: "Color: photos and brochures", builtIn: true, values: { source: "flatbed", color: "color", dpi: 300, quality: 85, format: "pdf" } },
  { id: "idcard", name: "ID card: both sides, private check", builtIn: true, values: { source: "idcard", color: "color", dpi: 300, format: "pdf", privacy: true } },
];

function loadUserPresets(): Preset[] {
  try {
    return JSON.parse(localStorage.getItem(PRESETS_KEY) ?? "[]") as Preset[];
  } catch {
    return [];
  }
}

function saveUserPresets(list: Preset[]) {
  try {
    localStorage.setItem(PRESETS_KEY, JSON.stringify(list));
  } catch {
    showMessage("error", "Couldn't save the preset on this computer.");
  }
}

const allPresets = () => [...loadUserPresets(), ...BUILT_IN_PRESETS];

function renderPresets(selected = "") {
  const user = loadUserPresets();
  const opt = (value: string, label: string) => {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    return o;
  };
  const head = opt("", "Preset: choose…");
  const groups: HTMLElement[] = [head];
  if (user.length) {
    const g = document.createElement("optgroup");
    g.label = "Your presets";
    g.append(...user.map((p) => opt(p.id, p.name)));
    groups.push(g);
  }
  const b = document.createElement("optgroup");
  b.label = "Ready-made";
  b.append(...BUILT_IN_PRESETS.map((p) => opt(p.id, p.name)));
  const a = document.createElement("optgroup");
  a.label = "Manage";
  a.append(opt("__save", "Save current settings as a preset…"));
  if (user.some((p) => p.id === selected)) a.append(opt("__delete", "Delete this preset"));
  groups.push(b, a);
  el.preset.replaceChildren(...groups);
  el.preset.value = selected;
  el.preset.dataset.current = selected;
}

function onPresetChange() {
  const v = el.preset.value;
  const current = el.preset.dataset.current ?? "";
  if (v === "__save") {
    el.preset.value = current;
    showPresetNamer();
    return;
  }
  if (v === "__delete") {
    saveUserPresets(loadUserPresets().filter((p) => p.id !== current));
    renderPresets("");
    showMessage("info", "Preset deleted.");
    return;
  }
  const p = allPresets().find((x) => x.id === v);
  if (!p) return renderPresets("");
  cancelPending();
  applySettings(p.values);
  saveSettings();
  renderPresets(p.id);
  showMessage("info", `Using “${p.name.split(":")[0]}”.`);
}

/** An inline name box (prompt() isn't available in Office add-ins). */
function showPresetNamer() {
  const row = el.preset.parentElement!.parentElement!;
  if (row.querySelector("#presetName")) return;
  const input = document.createElement("input");
  input.id = "presetName";
  input.placeholder = "Preset name";
  input.maxLength = 40;
  input.className = "min-w-0 flex-1 rounded-md border border-blue-500 px-2 py-1 text-xs outline-none ring-2 ring-blue-600/20";
  const save = document.createElement("button");
  save.type = "button";
  save.textContent = "Save";
  save.className = "rounded-md bg-blue-700 px-2 py-1 text-xs font-semibold text-white hover:bg-blue-800";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "×";
  cancel.title = "Cancel";
  cancel.className = "px-1 text-slate-500 hover:text-slate-900";
  const label = el.preset.parentElement!;
  label.classList.add("hidden");
  row.append(input, save, cancel);
  input.focus();
  const close = () => {
    input.remove();
    save.remove();
    cancel.remove();
    label.classList.remove("hidden");
  };
  const commit = () => {
    const name = input.value.trim();
    if (!name) return input.focus();
    const { bridgeUrl: _u, scannerId: _s, ...values } = currentSettings();
    const id = "u" + Date.now().toString(36);
    saveUserPresets([...loadUserPresets().filter((p) => p.name !== name), { id, name, values }]);
    close();
    renderPresets(id);
    showMessage("success", `Saved preset “${name}”.`);
  };
  save.addEventListener("click", commit);
  cancel.addEventListener("click", close);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") commit();
    if (e.key === "Escape") close();
  });
}

// ---------- Platform ----------
/** Scanning needs the Windows bridge. Elsewhere (Mac, Linux, ChromeOS) we guide people to add files instead. */
type Platform = "windows" | "mac" | "other";
function detectPlatform(): Platform {
  try {
    const p = Office.context.platform;
    if (p === Office.PlatformType.PC) return "windows";
    if (p === Office.PlatformType.Mac) return "mac";
  } catch {
    /* fall through to the user agent */
  }
  const ua = navigator.userAgent;
  if (/Windows/i.test(ua)) return "windows";
  if (/Macintosh|Mac OS X/i.test(ua)) return "mac";
  return "other";
}
let platform: Platform = "windows";

// ---------- UI helpers ----------
type Status = "connecting" | "online" | "offline" | "noscanner" | "files";
function setStatus(state: Status, text: string) {
  const colors = {
    connecting: "bg-slate-300",
    online: "bg-emerald-500",
    offline: "bg-red-500",
    noscanner: "bg-amber-500",
    files: "bg-blue-500",
  };
  el.statusDot.className = `h-2.5 w-2.5 rounded-full ${colors[state]}`;
  el.statusText.textContent = text;
  el.retryBtn.classList.toggle("hidden", state === "online" || state === "connecting" || state === "files");
  el.bridgeHelp.classList.toggle("hidden", state !== "offline");
  // Files-only mode (no bridge on this platform): hide scanner controls, show guidance, promote "Add files".
  const filesOnly = state === "files";
  el.macHelp.classList.toggle("hidden", !filesOnly);
  el.scanControls.classList.toggle("hidden", filesOnly);
  el.scanBtn.classList.toggle("hidden", filesOnly);
  // Without a scanner connection, "Add files" becomes the main action in the button row.
  el.fileLabel.className = filesOnly
    ? "flex min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md bg-blue-700 px-3 py-2 font-semibold text-white shadow-sm hover:bg-blue-800"
    : FILE_BTN_CLASS;
  const fileText = document.getElementById("fileLabelText");
  if (fileText) fileText.textContent = filesOnly ? "Add PDFs or images" : "File";
}

const FILE_BTN_CLASS =
  "flex shrink-0 cursor-pointer flex-col items-center justify-center gap-0.5 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:border-blue-700 hover:text-blue-800";

interface MessageAction {
  label: string;
  onClick: () => void;
}

function showMessage(kind: "info" | "success" | "error", text: string, actions: MessageAction[] = []) {
  const styles = {
    info: "bg-blue-50 text-blue-900 border border-blue-200",
    success: "bg-emerald-50 text-emerald-900 border border-emerald-200",
    error: "bg-red-50 text-red-900 border border-red-200",
  };
  el.message.className = `rounded-md px-2.5 py-2 text-xs ${styles[kind]}`;
  el.message.replaceChildren(document.createTextNode(text));
  for (const a of actions) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = a.label;
    b.className = "ml-1.5 font-semibold underline underline-offset-2 hover:no-underline";
    b.addEventListener("click", a.onClick);
    el.message.append(b);
  }
}

function clearMessage() {
  el.message.className = "hidden";
}

function refreshButtons() {
  el.scanBtn.disabled = busy || !bridgeOnline || !el.scanner.value;
  el.attachBtn.disabled = busy || pages.length === 0;
  el.replyBtn.disabled = el.replyAllBtn.disabled = busy || pages.length === 0;
  refreshFormatUi();
  el.scanBtn.textContent =
    busy && bridgeOnline
      ? "Working…"
      : pending?.kind === "flip"
        ? "Scan back sides"
        : pending?.kind === "idcard"
          ? "Scan back of card"
          : pages.length
            ? "Scan more pages"
            : "Scan";
}

function defaultFileName() {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `Scan_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** File name without extension, safe for attachments. */
function baseFileName(name: string) {
  const cleaned = name.replace(/\.(pdf|jpe?g)$/i, "").replace(/[\\/:*?"<>|]+/g, "_").trim();
  return cleaned || defaultFileName();
}

function refreshFormatUi() {
  const jpeg = getFormat() === "jpeg";
  el.fileExt.textContent = jpeg ? ".jpg" : ".pdf";
  el.attachLabel.textContent = jpeg
    ? pages.length > 1 ? `Attach ${pages.length} JPEGs to email` : "Attach JPEG to email"
    : "Attach PDF to email";
  el.replyLabel.textContent = jpeg ? (pages.length > 1 ? `Reply with ${pages.length} JPEGs` : "Reply with JPEG") : "Reply with PDF";
}

function refreshOptionsSummary() {
  const parts = [
    el.optOcr.checked && "Searchable",
    el.optPrivacy.checked && "Private check",
    el.optName.checked && "Smart name",
    el.optBlank.checked && "Skip blanks",
    Number(el.optSize.value) ? `Max ${el.optSize.value} MB` : "",
  ].filter(Boolean);
  el.optionsSummary.textContent = parts.length ? parts.join(" · ") : "Off";
}

const formatSize = (bytes: number) =>
  bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ---------- Pages ----------
function loadImageSize(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error("Could not read image"));
    img.src = dataUrl;
  });
}

let idCounter = 0;
const newId = () => `p${Date.now().toString(36)}${(idCounter++).toString(36)}`;

async function makePage(dataUrl: string, dpi: number | null, pdf?: PdfPageSource, size?: { width: number; height: number }): Promise<PageImage> {
  const { width, height } = size ?? (await loadImageSize(dataUrl));
  return { id: newId(), dataUrl, rotation: 0, dpi, width, height, pdf, hide: [], stamps: [], version: 0 };
}

async function addPage(dataUrl: string, dpi: number | null, pdf?: PdfPageSource, size?: { width: number; height: number }) {
  pages.push(await makePage(dataUrl, dpi, pdf, size));
}

function rotatePage(p: PageImage) {
  // Black boxes and signatures are kept on the page as shown, so they turn with it (a quarter turn clockwise).
  const turn = (r: Rect) => {
    const { x, y, w, h } = r;
    r.x = 1 - y - h;
    r.y = x;
    r.w = h;
    r.h = w;
  };
  p.hide.forEach(turn);
  for (const s of p.stamps) {
    turn(s);
    s.turn = ((s.turn ?? 0) + 90) % 360;
  }
  p.rotation = (p.rotation + 90) % 360;
  p.ocr = undefined;
  p.version++;
}

const ICONS: Record<string, string> = {
  left: '<path d="M15 6l-6 6 6 6"/>',
  right: '<path d="M9 6l6 6-6 6"/>',
  rotate: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
  remove: '<path d="M6 6l12 12M18 6L6 18"/>',
};

function iconButton(icon: keyof typeof ICONS, title: string, onClick: () => void, danger = false, disabled = false) {
  const b = document.createElement("button");
  b.type = "button";
  b.title = title;
  b.setAttribute("aria-label", title);
  b.disabled = disabled;
  b.innerHTML = `<svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[icon]}</svg>`;
  b.className = `grid h-6 flex-1 place-items-center rounded hover:bg-slate-100 disabled:opacity-30 disabled:hover:bg-transparent ${danger ? "text-slate-500 hover:!bg-red-50 hover:text-red-700" : "text-slate-600 hover:text-slate-900"}`;
  b.addEventListener("click", onClick);
  return b;
}

/** Small pictures of pages with their turn, black boxes and signatures applied. */
const thumbCache = new Map<string, string>();
const thumbKey = (p: PageImage) => `${p.id}:${p.version}:${p.rotation}`;
async function thumbFor(p: PageImage): Promise<string> {
  if (!needsRender(p)) return p.dataUrl;
  const key = thumbKey(p);
  let url = thumbCache.get(key);
  if (!url) {
    const longSide = Math.max(p.width, p.height);
    const canvas = await renderUpright(p, Math.min(1, 360 / longSide));
    url = canvas.toDataURL("image/jpeg", 0.8);
    thumbCache.set(key, url);
  }
  return url;
}

function renderPages() {
  el.pages.replaceChildren();
  pages.forEach((p, i) => {
    const li = document.createElement("li");
    li.className = "thumb overflow-hidden rounded-md bg-white ring-1 ring-slate-200";

    const frame = document.createElement("button");
    frame.type = "button";
    frame.title = `Open page ${i + 1}: rotate, black out, sign`;
    frame.className = "relative flex aspect-[3/4] w-full cursor-zoom-in items-center justify-center bg-slate-50 p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600/50";
    frame.addEventListener("click", () => openPreview(i));
    const img = document.createElement("img");
    img.alt = `Page ${i + 1}`;
    img.className = "max-h-full max-w-full bg-white shadow-sm";
    const known = needsRender(p) ? thumbCache.get(thumbKey(p)) : p.dataUrl;
    if (known) img.src = known;
    else {
      img.style.opacity = "0.4";
      void thumbFor(p).then((u) => {
        img.src = u;
        img.style.opacity = "";
      });
    }
    const label = document.createElement("span");
    label.className = "absolute left-1 top-1 min-w-4 rounded bg-slate-800/75 px-1 text-center text-[10px] font-semibold leading-4 text-white";
    label.textContent = String(i + 1);
    frame.append(img, label);
    if (p.hide.length || p.stamps.length) {
      const badge = document.createElement("span");
      badge.className = "absolute bottom-1 right-1 rounded bg-white/90 px-1 text-[9.5px] font-semibold leading-4 text-slate-700 ring-1 ring-slate-200";
      badge.textContent = [p.hide.length && "■ " + p.hide.length, p.stamps.length && "✍"].filter(Boolean).join(" ");
      badge.title = [p.hide.length && plural(p.hide.length, "black box"), p.stamps.length && "signed"].filter(Boolean).join(", ");
      frame.append(badge);
    }

    // Tools sit under the page so they never cover it.
    const tools = document.createElement("div");
    tools.className = "flex border-t border-slate-100 px-0.5 py-0.5";
    tools.append(
      iconButton("left", "Move earlier", () => movePage(i, -1), false, i === 0),
      iconButton("right", "Move later", () => movePage(i, 1), false, i === pages.length - 1),
      iconButton("rotate", "Rotate", () => {
        rotatePage(p);
        pagesChanged();
      }),
      iconButton("remove", "Remove page", () => {
        pages.splice(i, 1);
        pagesChanged();
      }, true),
    );

    li.append(frame, tools);
    el.pages.append(li);
  });

  el.pageCount.textContent = `(${pages.length})`;
  el.emptyHint.classList.toggle("hidden", pages.length > 0);
  el.clearBtn.classList.toggle("hidden", pages.length === 0);
  refreshButtons();
  renderPreview();
}

/** After any change to the list: redraw, and read text in the background if an option needs it. */
function pagesChanged() {
  renderPages();
  if (!pages.length) hideNameHint();
  scheduleBackgroundOcr();
}

function movePage(i: number, delta: number) {
  const j = i + delta;
  if (j < 0 || j >= pages.length) return;
  [pages[i], pages[j]] = [pages[j], pages[i]];
  pagesChanged();
}

// ---------- Text recognition ----------
const ocrRunning = new Map<PageImage, Promise<void>>();

/** Reads the page's text once (until it's rotated). */
function ensureOcr(p: PageImage): Promise<void> {
  if (p.ocr) return Promise.resolve();
  let job = ocrRunning.get(p);
  if (!job) {
    const rotation = p.rotation;
    job = (async () => {
      const canvas = await renderUpright(p, 1, false);
      const result = await recognize(canvas);
      if (p.rotation === rotation) p.ocr = result;
    })().finally(() => ocrRunning.delete(p));
    ocrRunning.set(p, job);
  }
  return job;
}

const wantsOcr = () => el.optOcr.checked || el.optPrivacy.checked || el.optName.checked;
let backgroundTimer = 0;

/** Reads pages in the background so attaching is quick, and the name suggestion appears early. */
function scheduleBackgroundOcr() {
  window.clearTimeout(backgroundTimer);
  if (!wantsOcr() || !pages.length) return;
  backgroundTimer = window.setTimeout(async () => {
    const first = pages[0];
    try {
      if (el.optName.checked && first) {
        await ensureOcr(first);
        if (pages[0] === first) offerName(first);
      }
      for (const p of [...pages]) if (pages.includes(p) && (el.optOcr.checked || el.optPrivacy.checked)) await ensureOcr(p);
    } catch (err) {
      console.warn("Text recognition failed", err);
    }
  }, 400);
}

// ---------- Smart file name ----------
let nameEdited = false;
let suggestion: Suggestion | null = null;
const dismissedNames = new Set<string>();

function offerName(p: PageImage) {
  if (!el.optName.checked || !p.ocr || nameEdited) return;
  const s = suggestName(p.ocr);
  if (!s || dismissedNames.has(s.name) || baseFileName(el.fileName.value) === s.name) return hideNameHint();
  suggestion = s;
  el.nameHintText.textContent = s.name;
  el.nameHint.title = `Suggested from page 1. Subject: ${s.subject}`;
  el.nameHint.classList.remove("hidden");
  el.nameHint.classList.add("flex");
}

function hideNameHint() {
  el.nameHint.classList.add("hidden");
  el.nameHint.classList.remove("flex");
}

async function useSuggestion() {
  if (!suggestion) return;
  el.fileName.value = suggestion.name;
  nameEdited = true;
  hideNameHint();
  // Also fill an empty subject (only in a new message, never overwriting what's typed).
  const item = Office.context.mailbox?.item as Office.MessageCompose | undefined;
  if (!readMode && item?.subject?.getAsync) {
    const current = await new Promise<string>((res) => item.subject.getAsync((r) => res(r.status === Office.AsyncResultStatus.Succeeded ? r.value : "x")));
    if (!current.trim()) {
      item.subject.setAsync(suggestion.subject);
      showMessage("success", "File name and subject filled in.");
      return;
    }
  }
  showMessage("success", "File name filled in.");
}

// ---------- Preview and page tools ----------
let previewIndex = -1;
const markup = createMarkup({
  layer: el.markLayer,
  onChange: () => {
    thumbCache.clear();
    renderPages();
  },
});

function openPreview(i: number) {
  previewIndex = i;
  el.preview.classList.remove("hidden");
  el.preview.classList.add("flex");
  renderPreview();
  el.previewClose.focus();
}

function closePreview() {
  previewIndex = -1;
  setHideTool(false);
  markup.show(null);
  el.preview.classList.add("hidden");
  el.preview.classList.remove("flex");
}

const uprightCache = new Map<string, string>();
async function uprightPicture(p: PageImage): Promise<string> {
  if (p.rotation === 0) return p.dataUrl;
  const key = `${p.id}:${p.rotation}`;
  let url = uprightCache.get(key);
  if (!url) {
    const longSide = Math.max(p.width, p.height);
    url = (await renderUpright(p, Math.min(1, 2000 / longSide), false)).toDataURL("image/jpeg", 0.88);
    uprightCache.set(key, url);
  }
  return url;
}

let previewInfoNote = "";
function renderPreview() {
  if (previewIndex < 0) return;
  if (pages.length === 0) return closePreview();
  previewIndex = Math.min(previewIndex, pages.length - 1);
  const p = pages[previewIndex];
  const index = previewIndex;

  el.previewTitle.textContent = `Page ${previewIndex + 1} of ${pages.length}`;
  void uprightPicture(p).then((src) => {
    if (previewIndex !== index || pages[index] !== p) return;
    if (el.previewImg.src !== src) el.previewImg.src = src;
    markup.show(p);
  });
  el.previewImg.alt = `Page ${previewIndex + 1}`;

  const w = p.rotation % 180 ? p.height : p.width;
  const h = p.rotation % 180 ? p.width : p.height;
  const dpi = p.dpi;
  const dims = dpi ? `${(w / dpi).toFixed(1)} × ${(h / dpi).toFixed(1)} in · ${dpi} dpi` : `${w} × ${h} px`;
  el.previewInfo.textContent = previewInfoNote || dims;
  el.toolCard.disabled = previewIndex >= pages.length - 1;
  el.toolCard.title =
    previewIndex >= pages.length - 1
      ? "ID card: add the back as the next page first"
      : "ID card: put this page and the next one on one page, like the front and back of a card";
  el.previewPrev.disabled = previewIndex === 0;
  el.previewNext.disabled = previewIndex === pages.length - 1;
}

function setPreviewNote(text: string) {
  previewInfoNote = text;
  el.previewInfo.textContent = text;
}

function stepPreview(delta: number) {
  const j = previewIndex + delta;
  if (j >= 0 && j < pages.length) {
    previewIndex = j;
    setPreviewNote("");
    renderPreview();
  }
}

function setHideTool(on: boolean) {
  markup.setTool(on ? "hide" : "none");
  el.toolHide.setAttribute("aria-pressed", String(on));
  if (on) setPreviewNote("Drag over anything you want to black out.");
  else if (previewInfoNote.startsWith("Drag over")) setPreviewNote("");
}

async function findOnPage() {
  const p = pages[previewIndex];
  if (!p) return;
  el.toolFind.disabled = true;
  setPreviewNote("Reading the page…");
  try {
    await ensureOcr(p);
    const found = findPrivate(p.ocr!).filter((f) => !isCovered(f, p.hide));
    if (!found.length) return setPreviewNote("No private details found on this page. Use Black out for anything else.");
    const boxes = found.map(({ x, y, w, h }) => ({ x, y, w, h }));
    p.hide.push(...boxes);
    p.version++;
    markup.markSuggested(boxes);
    markup.show(p);
    thumbCache.clear();
    renderPages();
    setPreviewNote(`Blacked out ${describeFindings(found)}. Press × on a box to keep it visible.`);
  } catch (err) {
    setPreviewNote(`Couldn't read this page: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    el.toolFind.disabled = false;
  }
}

function describeFindings(found: Finding[]) {
  const counts = new Map<string, number>();
  for (const f of found) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1);
  return [...counts].map(([k, n]) => (n > 1 ? `${k.toLowerCase()} (${n})` : `a ${k.toLowerCase()}`)).join(", ");
}

// ---------- ID card from any two pages (phone photos, files, scans) ----------
async function joinAsCard() {
  const i = previewIndex;
  const front = pages[i];
  const back = pages[i + 1];
  if (!front || !back) return;
  setHideTool(false);
  el.toolCard.disabled = true;
  setPreviewNote("Putting both sides on one page…");
  try {
    // Turned, blacked-out and signed pages are used as shown.
    const picture = async (p: PageImage) => (needsRender(p) ? (await renderUpright(p)).toDataURL("image/jpeg", 0.92) : p.dataUrl);
    const dpi = front.dpi && front.dpi === back.dpi && !front.pdf && !back.pdf ? front.dpi : null;
    const quality = Math.max(80, Number(el.quality.value));
    const card = await combineCardSides(await picture(front), await picture(back), dpi, quality);
    const page = await makePage(card.dataUrl, card.dpi, undefined, card);
    pages.splice(i, 2, page);
    thumbCache.clear();
    pagesChanged();
    const undo = () => {
      const at = pages.indexOf(page);
      if (at < 0) return;
      pages.splice(at, 1, front, back);
      pagesChanged();
      setPreviewNote("");
      showMessage("info", "Put the two pages back.");
    };
    showMessage("success", `Pages ${i + 1} and ${i + 2} are now one page, front on top.`, [{ label: "Undo", onClick: undo }]);
    renderPreview();
    previewInfoNote = "";
    el.previewInfo.replaceChildren(document.createTextNode("Both sides are on one page. "), linkButton("Undo", undo));
    return;
  } catch (err) {
    setPreviewNote(`Couldn't combine the pages: ${err instanceof Error ? err.message : String(err)}`);
    renderPreview();
  }
}

// ---------- Signature ----------
let sigPad: ReturnType<typeof createSignaturePad> | null = null;

function savedSignature(): { src: string; aspect: number } | null {
  try {
    return JSON.parse(localStorage.getItem(SIGNATURE_KEY) ?? "null");
  } catch {
    return null;
  }
}

function signPage() {
  setHideTool(false);
  const saved = savedSignature();
  if (saved) {
    markup.addStamp(saved.src, saved.aspect);
    setPreviewNote("");
    el.previewInfo.replaceChildren(
      document.createTextNode("Drag the signature into place; drag its corner to resize. "),
      linkButton("Draw a new one", () => {
        const p = pages[previewIndex];
        if (p) {
          p.stamps.pop();
          p.version++;
          markup.show(p);
          renderPages();
        }
        openSignaturePad();
      }),
    );
  } else openSignaturePad();
}

function linkButton(text: string, onClick: () => void) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = text;
  b.className = "font-semibold text-white underline underline-offset-2";
  b.addEventListener("click", onClick);
  return b;
}

function openSignaturePad() {
  el.sigDialog.classList.remove("hidden");
  el.sigDialog.classList.add("grid");
  sigPad ??= createSignaturePad(el.sigCanvas, () => (el.sigOk.disabled = !!sigPad?.isEmpty()));
  sigPad.clear();
}

function closeSignaturePad() {
  el.sigDialog.classList.add("hidden");
  el.sigDialog.classList.remove("grid");
}

function acceptSignature() {
  const sig = sigPad?.toPng();
  closeSignaturePad();
  if (!sig) return;
  try {
    localStorage.setItem(SIGNATURE_KEY, JSON.stringify(sig));
  } catch {
    /* not saved for next time; still placed */
  }
  markup.addStamp(sig.src, sig.aspect);
  setPreviewNote("Drag the signature into place; drag its corner to resize.");
}

// ---------- Bridge ----------
async function connect() {
  setStatus("connecting", "Connecting to scanner service…");
  bridgeOnline = false;
  refreshButtons();
  try {
    const health = await bridge.health();
    setBridgeEdition(health.edition, () => bridge.requestStoreReview());
    bridgeCanStop = health.features?.includes("stop") ?? false;
    document.getElementById("netScanBox")!.classList.toggle("hidden", !health.features?.includes("escl"));
    const updateNote = document.getElementById("updateNote");
    if (updateNote) {
      updateNote.classList.toggle("hidden", !health.updateAvailable);
      if (health.updateAvailable) document.getElementById("updateVersion")!.textContent = "v" + health.updateAvailable;
    }
    const scanners = await bridge.listScanners();
    const group = document.createElement("optgroup");
    group.label = `${scanners.length} scanner${scanners.length === 1 ? "" : "s"} available`;
    group.append(
      ...scanners.map((s) => {
        const o = document.createElement("option");
        o.value = s.id;
        o.dataset.name = s.name;
        o.textContent = s.manufacturer && !s.name.includes(s.manufacturer) ? `${s.name} (${s.manufacturer})` : s.name;
        return o;
      }),
    );
    el.scanner.replaceChildren(...(scanners.length ? [group] : []));
    if (settings.scannerId && scanners.some((s) => s.id === settings.scannerId)) el.scanner.value = settings.scannerId;

    bridgeOnline = true;
    if (scanners.length === 0) setStatus("noscanner", "Scanner service is running, but no scanner was found.");
    else setStatus("online", "Scanner ready");
  } catch (err) {
    el.scanner.replaceChildren();
    if (err instanceof BridgeUnreachableError && platform !== "windows")
      setStatus("files", platform === "mac" ? "Add scanned files on Mac" : "Add scanned files");
    else if (err instanceof BridgeUnreachableError) setStatus("offline", "Scanner service not reachable");
    else setStatus("noscanner", err instanceof Error ? err.message : String(err));
  }
  refreshButtons();
}

/** Ends a two-step scan early, keeping what was scanned. */
function cancelPending(keep = true) {
  const p = pending;
  if (!p) return;
  pending = null;
  if (keep) {
    const urls = p.kind === "flip" ? p.fronts : [p.front];
    void (async () => {
      for (const u of urls) await addPage(u, p.dpi);
      pagesChanged();
    })();
  }
  refreshButtons();
}

/** Takes blank pages out of a feeder batch; returns what was removed so it can be put back. */
async function dropBlanks(urls: string[]): Promise<{ kept: string[]; removed: number[] }> {
  const blanks = await Promise.all(urls.map((u) => isBlankPage(u).catch(() => false)));
  const removed = blanks.flatMap((b, i) => (b ? [i] : []));
  if (removed.length === urls.length) return { kept: urls, removed: [] }; // all blank: probably a wrong-side-up stack; keep them
  return { kept: urls.filter((_, i) => !blanks[i]), removed };
}

async function scan() {
  clearMessage();
  busy = true;
  refreshButtons();
  saveSettings();
  const dpi = pending?.dpi ?? Number(el.dpi.value);
  const uiSource = el.source.value as UiSource;
  const source: ScanSource = uiSource === "flip" ? "feeder" : uiSource === "idcard" ? "flatbed" : uiSource;
  showMessage("info", source === "flatbed" ? "Scanning…" : "Scanning from the feeder…");

  // Show live progress while the scanner works (a full feeder at high resolution can take minutes).
  const started = Date.now();
  const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  let stopping = false;
  if (bridgeCanStop) {
    el.stopBtn.disabled = false;
    el.stopBtn.textContent = "Stop";
    el.stopBtn.classList.remove("hidden");
    el.stopBtn.onclick = () => void requestStop();
  }
  const progressTimer = window.setInterval(async () => {
    const p = await bridge.progress();
    const elapsed = clock(Math.floor((Date.now() - started) / 1000));
    if (!busy) return;
    if (stopping || p?.stopping) showMessage("info", `Stopping… the scanner finishes the page it's on (${elapsed})`);
    else if (p && p.pages > 0) showMessage("info", `Scanning… ${p.pages} page${p.pages === 1 ? "" : "s"} so far (${elapsed})`);
    else showMessage("info", `${source === "flatbed" ? "Scanning" : "Scanning from the feeder"}… (${elapsed})`);
  }, 1000);

  let after: (() => void) | null = null;
  try {
    const { pages: scanned, warning, note } = await bridge.scan({
      deviceId: el.scanner.value || null,
      deviceName: el.scanner.selectedOptions[0]?.dataset.name || null,
      source,
      dpi,
      color: el.color.value as ColorMode,
      pageSize: el.pageSize.value as PageSize,
      jpegQuality: Number(el.quality.value),
    });
    let urls = scanned.map((b64) => `data:image/jpeg;base64,${b64}`);

    if (uiSource === "idcard") {
      if (!urls.length) {
        if (note) showMessage("info", note);
      } else if (pending?.kind !== "idcard") {
        pending = { kind: "idcard", front: urls[0], dpi };
        after = () =>
          showMessage("info", "Front scanned. Turn the card over in the same spot and click Scan back of card.", [
            { label: "Skip the back", onClick: () => cancelPending() },
          ]);
      } else {
        const front = pending.front;
        pending = null;
        const quality = Math.max(80, Number(el.quality.value));
        const combined = await combineCardSides(front, urls[0], dpi, quality);
        await addPage(combined.dataUrl, dpi, undefined, combined);
        after = () => showMessage("success", "Both sides are on one page." + (el.optPrivacy.checked ? " The card number will be checked before attaching." : ""));
      }
      return;
    }

    // Blank pages from the feeder (empty backs of one-sided pages, separator sheets)
    let removedNote = "";
    let undo: MessageAction[] = [];
    const fromFeeder = source !== "flatbed";
    const firstHalfOfFlip = uiSource === "flip" && pending?.kind !== "flip";
    if (fromFeeder && el.optBlank.checked && !firstHalfOfFlip && urls.length > 1) {
      // For a flipped stack, judge the whole interleaved set so a blank back is dropped, not its front.
      if (uiSource !== "flip") {
        const { kept, removed } = await dropBlanks(urls);
        if (removed.length) {
          const all = urls;
          const before = pages.length;
          removedNote = ` Removed ${plural(removed.length, "blank page")}.`;
          undo = [
            {
              label: "Put them back",
              onClick: async () => {
                pages.splice(before, kept.length);
                for (const [i, u] of all.entries()) pages.splice(before + i, 0, await makePage(u, dpi));
                pagesChanged();
                showMessage("info", `Put back ${plural(removed.length, "blank page")}.`);
              },
            },
          ];
          urls = kept;
        }
      }
    }

    if (uiSource === "flip" && pending?.kind !== "flip") {
      if (!urls.length) {
        if (note) showMessage("info", note);
        return;
      }
      pending = { kind: "flip", fronts: urls, dpi };
      after = () =>
        showMessage(
          "info",
          `Scanned ${plural(urls.length, "front")}. Take the stack out, turn it over without reordering, put it back in the feeder and click Scan back sides.`,
          [{ label: "Fronts only", onClick: () => cancelPending() }],
        );
      return;
    }

    if (uiSource === "flip" && pending?.kind === "flip") {
      // Turned over, the stack feeds last page first: the first back scanned belongs to the last front.
      const fronts = pending.fronts;
      pending = null;
      const backs = [...urls].reverse();
      let merged: string[] = [];
      for (let i = 0; i < Math.max(fronts.length, backs.length); i++) {
        if (fronts[i]) merged.push(fronts[i]);
        if (backs[i]) merged.push(backs[i]);
      }
      let mismatch = "";
      if (fronts.length !== backs.length)
        mismatch = ` ${plural(fronts.length, "front")} but ${plural(backs.length, "back")}: check the order.`;
      if (el.optBlank.checked) {
        const { kept, removed } = await dropBlanks(merged);
        if (removed.length) removedNote = ` Removed ${plural(removed.length, "blank page")}.`;
        merged = kept;
      }
      for (const u of merged) await addPage(u, dpi);
      after = () => showMessage(mismatch ? "error" : "success", `Added ${plural(merged.length, "page")} in order.${removedNote}${mismatch}`);
      return;
    }

    for (const u of urls) await addPage(u, dpi);
    const added = `Added ${plural(urls.length, "page")}.${removedNote}`;
    after = () => {
      if (warning) showMessage("error", `${added} ${warning}`, undo);
      else if (scanned.length === 0 && note) showMessage("info", note);
      else if (note) showMessage("info", note, undo);
      else showMessage("success", added + (source === "flatbed" ? " Place the next page and scan again, or " + (readMode ? "reply." : "attach.") : ""), undo);
    };
  } catch (err) {
    if (err instanceof BridgeUnreachableError) {
      setStatus("offline", "Lost connection to the scanner service");
      bridgeOnline = false;
      showMessage("error", "The scanner service stopped responding.");
    } else {
      showMessage("error", err instanceof BridgeError ? err.message : `Scan failed: ${String(err)}`);
    }
  } finally {
    window.clearInterval(progressTimer);
    el.stopBtn.classList.add("hidden");
    el.stopBtn.onclick = null;
    busy = false;
    pagesChanged();
    after?.();
  }

  // Stop: ask the bridge to stop; the scan request above then returns the pages kept.
  async function requestStop() {
    if (stopping) return;
    stopping = true;
    el.stopBtn.disabled = true;
    el.stopBtn.textContent = "Stopping…";
    showMessage("info", "Stopping… the scanner finishes the page it's on.");
    try {
      await bridge.cancelScan();
    } catch {
      stopping = false;
      el.stopBtn.disabled = false;
      el.stopBtn.textContent = "Stop";
      showMessage("error", "Couldn't stop the scan. It will finish on its own.");
    }
  }
}

// ---------- Attach / reply ----------
function addAttachment(base64: string, name: string): Promise<string> {
  return new Promise((resolve, reject) => {
    Office.context.mailbox.item!.addFileAttachmentFromBase64Async(base64, name, { isInline: false }, (r) =>
      r.status === Office.AsyncResultStatus.Succeeded ? resolve(r.value) : reject(r.error),
    );
  });
}

/** Outlook can put Base64 files straight into a reply (Mailbox 1.15: Windows, web, new Outlook). */
const replyTakesBase64 = () => Office.context.requirements.isSetSupported("Mailbox", "1.15");

/**
 * Opens a reply (or reply all) with the files attached. Where Outlook can't take Base64 files in a reply
 * (Outlook on Mac), each file goes through a short-lived encrypted link that Outlook fetches instead.
 */
async function openReply(files: { name: string; base64: string }[], all: boolean): Promise<void> {
  const item = Office.context.mailbox.item as Office.MessageRead;
  let attachments: { type: string; name: string; base64file?: string; url?: string }[];
  if (replyTakesBase64()) attachments = files.map((f) => ({ type: "base64", name: f.name, base64file: f.base64 }));
  else {
    attachments = [];
    for (const f of files) attachments.push({ type: "file", name: f.name, url: await replyLink(f.base64, f.name) });
  }
  const data = { htmlBody: "", attachments } as unknown as Office.ReplyFormData;
  const asyncOpen = all ? item.displayReplyAllFormAsync : item.displayReplyFormAsync;
  if (typeof asyncOpen === "function")
    return new Promise((resolve, reject) =>
      asyncOpen.call(item, data, (r: Office.AsyncResult<void>) => (r.status === Office.AsyncResultStatus.Succeeded ? resolve() : reject(r.error))),
    );
  // Before Mailbox 1.9 only the synchronous form exists.
  if (all) item.displayReplyAllForm(data);
  else item.displayReplyForm(data);
}

/** Steps tried, in order, until the file fits the size limit. */
const FIT_STEPS: { quality: number; scale: number }[] = [
  { quality: 0, scale: 1 }, // the chosen quality
  { quality: 60, scale: 1 },
  { quality: 50, scale: 0.85 },
  { quality: 45, scale: 0.7 },
  { quality: 40, scale: 0.55 },
  { quality: 35, scale: 0.45 },
];

/** Reads every page that needs it, showing progress. */
async function readPagesForAttach(): Promise<boolean> {
  const need = pages.filter((p) => !p.ocr && ((el.optOcr.checked && !(p.pdf && !p.hide.length)) || el.optPrivacy.checked));
  if (!need.length) return true;
  try {
    for (const [i, p] of need.entries()) {
      showMessage("info", `Reading the text on the pages… ${i + 1} of ${need.length}`);
      await ensureOcr(p);
    }
    return true;
  } catch (err) {
    console.warn("Text recognition failed", err);
    showMessage("error", "Couldn't read the text on the pages, so the file won't be searchable or checked for private details.");
    await new Promise((r) => setTimeout(r, 1800));
    return false;
  }
}

/** Private details not yet blacked out; asks what to do. Returns false to stop attaching. */
async function checkPrivate(): Promise<boolean> {
  const found: { page: PageImage; index: number; f: Finding }[] = [];
  pages.forEach((p, index) => {
    if (!p.ocr) return;
    const kept = keptVisible.get(p);
    for (const f of findPrivate(p.ocr)) if (!isCovered(f, p.hide) && !kept?.has(f.key)) found.push({ page: p, index, f });
  });
  if (!found.length) return true;

  const byKind = new Map<string, Set<number>>();
  for (const { f, index } of found) {
    if (!byKind.has(f.kind)) byKind.set(f.kind, new Set());
    byKind.get(f.kind)!.add(index + 1);
  }
  el.privList.replaceChildren(
    ...[...byKind].map(([kind, nums]) => {
      const li = document.createElement("li");
      const list = [...nums];
      li.textContent = `${kind} on page${list.length > 1 ? "s" : ""} ${list.join(", ")}`;
      return li;
    }),
  );
  showMessage("info", "Found private details. Choose what to do.");
  el.privDialog.classList.remove("hidden");
  el.privDialog.classList.add("grid");
  el.privHide.focus();

  const choice = await new Promise<"hide" | "review" | "keep">((resolve) => {
    const pick = (c: "hide" | "review" | "keep") => () => resolve(c);
    el.privHide.onclick = pick("hide");
    el.privReview.onclick = pick("review");
    el.privKeep.onclick = pick("keep");
  });
  el.privDialog.classList.add("hidden");
  el.privDialog.classList.remove("grid");

  if (choice === "keep") {
    for (const { page, f } of found) {
      if (!keptVisible.has(page)) keptVisible.set(page, new Set());
      keptVisible.get(page)!.add(f.key);
    }
    return true;
  }
  const added: Rect[] = [];
  for (const { page, f } of found) {
    const box = { x: f.x, y: f.y, w: f.w, h: f.h };
    page.hide.push(box);
    page.version++;
    added.push(box);
  }
  thumbCache.clear();
  renderPages();
  if (choice === "review") {
    markup.markSuggested(added);
    openPreview(found[0].index);
    setPreviewNote("Check the black boxes. Press × on one to keep it visible. Then close and attach again.");
    showMessage("info", "Check the blacked-out details, then attach again.");
    return false;
  }
  return true;
}

async function deliver(all = false) {
  if (!pages.length) return;
  busy = true;
  refreshButtons();
  clearMessage();
  const base = baseFileName(el.fileName.value);
  const format = getFormat();
  // Replies through a link (Outlook on Mac) can carry up to 4 MB per file.
  const viaLink = readMode && !replyTakesBase64();
  const chosen = Number(el.optSize.value) * 1024 * 1024;
  const limit = viaLink ? Math.min(chosen || Infinity, MAX_LINK_FILE_BYTES) : chosen;
  const limitLabel = limit === chosen ? `${el.optSize.value} MB` : "4 MB, the most a reply on this Outlook can take";
  const quality = Number(el.quality.value);

  try {
    let haveText = true;
    if (el.optOcr.checked || el.optPrivacy.checked) haveText = await readPagesForAttach();
    if (haveText && el.optPrivacy.checked && !(await checkPrivate())) return;

    let files: { name: string; base64: string }[] = [];
    let total = 0;
    const steps = limit ? FIT_STEPS : FIT_STEPS.slice(0, 1);
    let step = 0;
    for (; step < steps.length; step++) {
      const q = steps[step].quality || quality;
      const scale = steps[step].scale;
      if (step > 0) showMessage("info", `Making the file smaller to fit ${limitLabel.split(",")[0]}…`);
      if (format === "pdf") {
        if (step === 0) showMessage("info", "Creating PDF…");
        const { base64, size } = await buildPdfBase64(pages, base, { quality: q, scale, textLayer: el.optOcr.checked && haveText });
        files = [{ name: `${base}.pdf`, base64 }];
        total = size;
      } else {
        if (step === 0) showMessage("info", "Preparing JPEG images…");
        const digits = Math.max(2, String(pages.length).length);
        files = [];
        for (const [i, p] of pages.entries())
          files.push({
            name: pages.length === 1 ? `${base}.jpg` : `${base}_${String(i + 1).padStart(digits, "0")}.jpg`,
            base64: await pageToJpegBase64(p, q, scale),
          });
        total = files.reduce((n, f) => n + Math.floor((f.base64.length * 3) / 4), 0);
      }
      if (!limit || total <= limit) break;
    }
    const shrunk = step > 0 && step < steps.length;
    if (limit && total > limit) {
      showMessage(
        "error",
        `Even at the lowest quality the ${format === "pdf" ? "PDF" : "images"} come to ${formatSize(total)}, over the ${limitLabel} limit. ${viaLink ? "Send fewer pages per reply, or use grayscale or a lower resolution." : "Split the pages into two emails, or raise the limit in Options."}`,
      );
      return;
    }
    if (!limit && total > WARN_SIZE_BYTES) {
      showMessage(
        "error",
        `The ${format === "pdf" ? "PDF is" : "images total"} ${formatSize(total)}, which may exceed your mail server's limit. Set a size limit in Options, or use a lower resolution or grayscale.`,
      );
      return;
    }

    if (readMode) {
      showMessage("info", "Opening the reply…");
      await openReply(files, all);
      showMessage("success", `Reply opened with ${files.length === 1 ? files[0].name : plural(files.length, "image")} (${formatSize(total)}).`);
    } else {
      for (const [i, f] of files.entries()) {
        showMessage("info", files.length > 1 ? `Attaching ${f.name} (${i + 1} of ${files.length})…` : `Attaching ${f.name} (${formatSize(total)})…`);
        await addAttachment(f.base64, f.name);
      }
      const extras = [
        format === "pdf" && el.optOcr.checked && haveText && "searchable",
        shrunk && `made smaller to fit ${limitLabel.split(",")[0]}`,
      ].filter(Boolean) as string[];
      if (extras.length) extras[0] = extras[0][0].toUpperCase() + extras[0].slice(1);
      showMessage(
        "success",
        (files.length === 1
          ? `Attached ${files[0].name} (${format === "pdf" ? plural(pages.length, "page") + ", " : ""}${formatSize(total)}).`
          : `Attached ${plural(files.length, "JPEG image")} (${formatSize(total)} total).`) + (extras.length ? ` ${extras.join("; ")}.` : ""),
      );
    }

    pages = [];
    thumbCache.clear();
    uprightCache.clear();
    el.fileName.value = defaultFileName();
    nameEdited = false;
    hideNameHint();
    pagesChanged();
    recordSuccessfulAttach();
  } catch (err) {
    const msg = (err as Office.Error)?.message ?? String(err);
    showMessage("error", `Couldn't ${readMode ? "open the reply" : "attach the " + (format === "pdf" ? "PDF" : "images")}: ${msg}`);
  } finally {
    busy = false;
    refreshButtons();
  }
}

// ---------- File fallback ----------
function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

const isPdf = (f: File) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);
const isImage = (f: File) => /^image\/(jpeg|png)$/.test(f.type) || /\.(jpe?g|png)$/i.test(f.name);

async function addFiles(files: FileList | File[]) {
  const list = Array.from(files);
  if (!list.length) return;
  busy = true;
  refreshButtons();
  let added = 0;
  let skipped = 0;
  const problems: string[] = [];
  try {
    for (const f of list) {
      if (isPdf(f)) {
        showMessage("info", `Reading ${f.name}…`);
        try {
          const rendered = await readPdf(f);
          for (const r of rendered) await addPage(r.dataUrl, null, r.source, { width: r.width, height: r.height });
          added += rendered.length;
        } catch (err) {
          problems.push(err instanceof PdfReadError ? err.message : `${f.name} couldn't be read.`);
        }
      } else if (isImage(f)) {
        await addPage(await readAsDataUrl(f), null);
        added++;
      } else {
        skipped++;
      }
    }
  } finally {
    busy = false;
    pagesChanged();
  }

  if (problems.length) showMessage("error", problems.join(" "));
  else if (added)
    showMessage("success", `Added ${added} page${added === 1 ? "" : "s"}.` + (skipped ? ` Skipped ${skipped} file${skipped === 1 ? "" : "s"} that weren't PDF, JPG or PNG.` : ""));
  else showMessage("error", "Only PDF, JPG and PNG files can be added.");
}

// Drag and drop files anywhere on the panel
function initDragAndDrop() {
  let depth = 0;
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  document.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    el.dropHint.classList.replace("hidden", "grid");
  });
  document.addEventListener("dragover", (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  document.addEventListener("dragleave", () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) el.dropHint.classList.replace("grid", "hidden");
  });
  document.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    el.dropHint.classList.replace("grid", "hidden");
    if (e.dataTransfer?.files.length) void addFiles(e.dataTransfer.files);
  });
}

// ---------- Init ----------
Office.onReady((info) => {
  if (info.host !== Office.HostType.Outlook) {
    showMessage("error", "This add-in runs in Outlook.");
  } else if (!Office.context.requirements.isSetSupported("Mailbox", "1.8")) {
    showMessage("error", "This version of Outlook doesn't support adding attachments from add-ins (needs Mailbox 1.8).");
  }

  // Opened on a received email: the scan goes into a reply instead of this message.
  const item = Office.context.mailbox?.item as { addFileAttachmentFromBase64Async?: unknown; displayReplyFormAsync?: unknown } | undefined;
  readMode = !!item && typeof item.addFileAttachmentFromBase64Async !== "function" && typeof item.displayReplyFormAsync === "function";
  el.attachBtn.classList.toggle("hidden", readMode);
  el.replyRow.classList.toggle("hidden", !readMode);
  el.replyRow.classList.toggle("grid", readMode);

  el.bridgeUrl.value = settings.bridgeUrl;
  applySettings(settings);
  el.fileName.value = defaultFileName();
  el.year.textContent = String(new Date().getFullYear());
  for (const r of formatRadios())
    r.addEventListener("change", () => {
      saveSettings();
      refreshFormatUi();
    });
  renderPresets("");
  el.preset.addEventListener("change", onPresetChange);

  // Options
  for (const o of [el.optOcr, el.optPrivacy, el.optName, el.optBlank, el.optSize])
    o.addEventListener("change", () => {
      saveSettings();
      refreshOptionsSummary();
      scheduleBackgroundOcr();
      if (!el.optName.checked) hideNameHint();
      else if (pages[0]?.ocr) offerName(pages[0]);
    });

  // Name suggestion
  el.fileName.addEventListener("input", () => (nameEdited = true));
  el.nameUse.addEventListener("click", () => void useSuggestion());
  el.nameDismiss.addEventListener("click", () => {
    if (suggestion) dismissedNames.add(suggestion.name);
    hideNameHint();
  });

  // Preview controls and page tools
  el.previewClose.addEventListener("click", closePreview);
  el.previewPrev.addEventListener("click", () => stepPreview(-1));
  el.previewNext.addEventListener("click", () => stepPreview(1));
  el.previewRotate.addEventListener("click", () => {
    const p = pages[previewIndex];
    if (!p) return;
    rotatePage(p);
    markup.show(p);
    pagesChanged();
  });
  el.previewDelete.addEventListener("click", () => {
    if (previewIndex < 0) return;
    pages.splice(previewIndex, 1);
    pagesChanged();
  });
  el.toolHide.addEventListener("click", () => setHideTool(markup.tool !== "hide"));
  el.toolFind.addEventListener("click", () => void findOnPage());
  el.toolSign.addEventListener("click", signPage);
  el.toolCard.addEventListener("click", () => void joinAsCard());
  el.sigClear.addEventListener("click", () => sigPad?.clear());
  el.sigCancel.addEventListener("click", closeSignaturePad);
  el.sigOk.addEventListener("click", acceptSignature);
  el.preview.addEventListener("click", (e) => {
    if (e.target === el.preview || e.target === el.previewImg.parentElement?.parentElement) closePreview();
  });
  document.addEventListener("keydown", (e) => {
    if (previewIndex < 0 || !el.sigDialog.classList.contains("hidden")) return;
    if ((e.target as HTMLElement)?.closest("input,textarea")) return;
    if (e.key === "Escape") closePreview();
    else if (e.key === "ArrowLeft") stepPreview(-1);
    else if (e.key === "ArrowRight") stepPreview(1);
    else if (e.key.toLowerCase() === "r") el.previewRotate.click();
    else return;
    e.preventDefault();
  });

  el.retryBtn.addEventListener("click", connect);
  const netAddr = document.getElementById("netScanAddr") as HTMLInputElement;
  const netAdd = document.getElementById("netScanAdd") as HTMLButtonElement;
  const addNetworkScanner = async () => {
    const address = netAddr.value.trim();
    if (!address) return netAddr.focus();
    netAdd.disabled = true;
    showMessage("info", `Looking for a scanner at ${address}…`);
    try {
      const s = await bridge.addNetworkScanner(address);
      settings.scannerId = s.id;
      netAddr.value = "";
      await connect();
      el.scanner.value = s.id;
      saveSettings();
      showMessage("success", `Added ${s.name}.`);
    } catch (err) {
      showMessage("error", err instanceof Error ? err.message : String(err));
    } finally {
      netAdd.disabled = false;
    }
  };
  netAdd.addEventListener("click", () => void addNetworkScanner());
  netAddr.addEventListener("keydown", (e) => e.key === "Enter" && void addNetworkScanner());
  el.scanBtn.addEventListener("click", scan);
  el.attachBtn.addEventListener("click", () => void deliver());
  el.replyBtn.addEventListener("click", () => void deliver(false));
  el.replyAllBtn.addEventListener("click", () => void deliver(true));
  el.clearBtn.addEventListener("click", () => {
    pages = [];
    pending = null;
    thumbCache.clear();
    uprightCache.clear();
    pagesChanged();
    clearMessage();
  });
  el.fileInput.addEventListener("change", () => {
    if (el.fileInput.files?.length) void addFiles(el.fileInput.files);
    el.fileInput.value = "";
  });
  el.source.addEventListener("change", () => {
    if (pending) cancelPending();
  });
  const markCustom = () => renderPresets("");
  for (const s of [el.scanner, el.source, el.color, el.dpi, el.pageSize])
    s.addEventListener("change", () => {
      saveSettings();
      if (s !== el.scanner) markCustom();
    });
  el.quality.addEventListener("input", () => (el.qualityValue.textContent = el.quality.value));
  el.quality.addEventListener("change", saveSettings);
  el.bridgeUrl.addEventListener("change", () => {
    saveSettings();
    bridge.setBaseUrl(el.bridgeUrl.value.trim() || DEFAULT_BRIDGE_URL);
    void connect();
  });

  platform = detectPlatform();
  initFeedback();
  initDragAndDrop();
  initPhonePanel({
    onPage: async (p) => {
      await addPage(p.dataUrl, null, undefined, { width: p.width, height: p.height });
      pagesChanged();
    },
    onFinished: (n) => {
      if (n) showMessage("success", `Added ${n} page${n === 1 ? "" : "s"} from your phone. Review them, then ${readMode ? "reply" : "attach"}.`);
    },
  });
  pagesChanged();
  void connect();
});
