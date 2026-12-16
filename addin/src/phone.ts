import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/700.css";
import "./phone.css";
import { applyLook, findPageIn, fullQuad, loadPhoto, rotate90, straighten, toJpeg, type Look, type Point, type Quad } from "./docscan";
import { parseLink, ping, PhoneApiError, sendPage, type PhoneLink } from "./phonelink";
import { createSignaturePad, type SignaturePad } from "./sigpad";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const ui = {
  top: $("top"),
  conn: $("conn"),
  start: $("start"),
  startBtn: $<HTMLButtonElement>("startBtn"),
  library: $<HTMLInputElement>("library"),
  nativeCamera: $<HTMLInputElement>("nativeCamera"),
  camera: $("camera"),
  video: $<HTMLVideoElement>("video"),
  overlay: $<HTMLCanvasElement>("overlay"),
  flash: $("flash"),
  camClose: $<HTMLButtonElement>("camClose"),
  torchBtn: $<HTMLButtonElement>("torchBtn"),
  autoBtn: $<HTMLButtonElement>("autoBtn"),
  camHint: $("camHint"),
  stackBtn: $<HTMLButtonElement>("stackBtn"),
  stackImg: $<HTMLImageElement>("stackImg"),
  stackCount: $("stackCount"),
  shutter: $<HTMLButtonElement>("shutter"),
  shutterRing: document.getElementById("shutterRing") as unknown as SVGCircleElement,
  camDone: $<HTMLButtonElement>("camDone"),
  review: $("review"),
  reviewTitle: $("reviewTitle"),
  pages: $<HTMLOListElement>("pages"),
  addMore: $<HTMLButtonElement>("addMore"),
  sendBtn: $<HTMLButtonElement>("sendBtn"),
  editor: $("editor"),
  edTitle: $("edTitle"),
  edBack: $<HTMLButtonElement>("edBack"),
  edDelete: $<HTMLButtonElement>("edDelete"),
  stage: $("stage"),
  view: $<HTMLCanvasElement>("view"),
  working: $("working"),
  resultTools: $("resultTools"),
  cropTools: $("cropTools"),
  rotateBtn: $<HTMLButtonElement>("rotateBtn"),
  edgesBtn: $<HTMLButtonElement>("edgesBtn"),
  retakeBtn: $<HTMLButtonElement>("retakeBtn"),
  signBtn: $<HTMLButtonElement>("signBtn"),
  placeTools: $("placeTools"),
  sigBox: $("sigBox"),
  sigImg: $<HTMLImageElement>("sigImg"),
  sigGrip: $("sigGrip"),
  sigRemove: $<HTMLButtonElement>("sigRemove"),
  sigPlaced: $<HTMLButtonElement>("sigPlaced"),
  sigRedraw: $<HTMLButtonElement>("sigRedraw"),
  sigSheet: $("sigSheet"),
  sigPad: $<HTMLCanvasElement>("sigPad"),
  sigPadClear: $<HTMLButtonElement>("sigPadClear"),
  sigPadCancel: $<HTMLButtonElement>("sigPadCancel"),
  sigPadOk: $<HTMLButtonElement>("sigPadOk"),
  edDone: $<HTMLButtonElement>("edDone"),
  wholeBtn: $<HTMLButtonElement>("wholeBtn"),
  applyBtn: $<HTMLButtonElement>("applyBtn"),
  sending: $("sending"),
  sendingTitle: $("sendingTitle"),
  sendingBar: $("sendingBar"),
  sendingText: $("sendingText"),
  finished: $("finished"),
  finishedText: $("finishedText"),
  moreBtn: $<HTMLButtonElement>("moreBtn"),
  problem: $("problem"),
  problemTitle: $("problemTitle"),
  problemText: $("problemText"),
  toast: $("toast"),
};

// ---------------------------------------------------------------- screens

type Screen = "start" | "camera" | "review" | "editor" | "sending" | "finished" | "problem";
let screen: Screen = "start";
function show(next: Screen) {
  screen = next;
  for (const s of ["start", "camera", "review", "editor", "sending", "finished", "problem"] as Screen[])
    (ui as unknown as Record<string, HTMLElement>)[s].hidden = s !== next;
  document.body.classList.toggle("dark", next === "review" || next === "editor" || next === "sending" || next === "finished");
  ui.top.hidden = next === "camera" || next === "editor";
  window.scrollTo(0, 0);
}

function setConn(state: "connecting" | "ok" | "bad", text: string) {
  ui.conn.dataset.state = state;
  ui.conn.textContent = text;
}

let toastTimer = 0;
function toast(text: string, kind: "info" | "error" = "info") {
  ui.toast.textContent = text;
  ui.toast.dataset.kind = kind;
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (ui.toast.hidden = true), 4200);
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function problem(title: string, html: string) {
  ui.problemTitle.textContent = title;
  ui.problemText.innerHTML = html;
  setConn("bad", "Not connected");
  closeCamera();
  show("problem");
}
const expired = () =>
  problem("This code has expired", "In Outlook, open Scan 2 PDF and choose <b>Phone</b> to show a new QR code.");

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));

// ---------------------------------------------------------------- connection

const link: PhoneLink | null = parseLink(location.hash);
// The key lives only in the address bar's #fragment: keep it out of history and screenshots of the URL.
if (link) history.replaceState(null, "", location.pathname);

async function connect() {
  if (!link) {
    problem("Open this page from Outlook", "In Outlook, open Scan 2 PDF, choose <b>Phone</b>, then scan the QR code with this phone's camera.");
    return;
  }
  try {
    await ping(link);
    setConn("ok", "Connected to Outlook");
    show("start");
  } catch (err) {
    if (err instanceof PhoneApiError && (err.status === 410 || err.status === 403)) expired();
    else problem("Can't connect", err instanceof Error ? escapeHtml(err.message) : "Please try again.");
  }
}

// ---------------------------------------------------------------- pages (kept as compressed images)

interface Page {
  id: number;
  photo: Blob; // the captured photo (JPEG, ≤ 2400 px), so edits can start from the original
  quad: Quad; // page corners in the photo
  look: Look;
  turns: number;
  /** A signature on the finished page, as fractions of its width and height. */
  sig?: Signature;
  result: Blob | null; // the finished page (JPEG) that gets sent
  thumb: string;
  busy: boolean;
}
interface Signature {
  src: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Clockwise degrees: the signature turns with the page. */
  turn: number;
}

const pages: Page[] = [];
let nextId = 1;
let lastLook: Look = "document";
let retakeIndex: number | null = null;

// Image work runs one job at a time, in order.
let work: Promise<unknown> = Promise.resolve();
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = work.then(job, job);
  work = run.catch(() => undefined);
  return run;
}

const canvasToBlob = (c: HTMLCanvasElement, q: number) =>
  new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("Couldn't encode the image."))), "image/jpeg", q));

/** Adds a photo as a page (or replaces the page being retaken). `hint` is the page outline seen live. */
async function addFromCanvas(photo: HTMLCanvasElement, hint: Quad | null): Promise<Page> {
  const det = findPageIn(photo, 480);
  const quad = det && det.confidence >= 0.35 ? det.quad : hint ?? fullQuad(photo);
  const page: Page = { id: nextId++, photo: await canvasToBlob(photo, 0.9), quad, look: lastLook, turns: 0, result: null, thumb: "", busy: true };
  if (retakeIndex !== null && pages[retakeIndex]) {
    page.look = pages[retakeIndex].look;
    pages[retakeIndex] = page;
    retakeIndex = null;
  } else {
    pages.push(page);
  }
  await renderPage(page, photo);
  return page;
}

/** Produces the finished page image (and thumbnail) from the photo and the page's settings. */
async function renderPage(page: Page, photo?: HTMLCanvasElement): Promise<HTMLCanvasElement> {
  page.busy = true;
  paintReview();
  await nextFrame();
  const src = photo ?? (await loadPhoto(page.photo));
  const out = await compose(page, src);
  page.result = await toJpeg(out, page.look === "color" || page.look === "original" ? 0.82 : 0.78);
  page.thumb = thumbnail(out);
  page.busy = false;
  paintReview();
  updateStack();
  return out;
}

/** The finished page: straightened, with its look, turned, and signed. */
async function compose(page: Page, photo: HTMLCanvasElement, withSig = true): Promise<HTMLCanvasElement> {
  let out = applyLook(straighten(photo, page.quad), page.look);
  for (let i = 0; i < page.turns; i++) out = rotate90(out);
  if (withSig && page.sig) await drawSignature(out, page.sig);
  return out;
}

function loadImg(src: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = () => rej(new Error("Couldn't read the signature."));
    i.src = src;
  });
}

async function drawSignature(c: HTMLCanvasElement, s: Signature) {
  const img = await loadImg(s.src);
  const g = c.getContext("2d")!;
  const bw = s.w * c.width;
  const bh = s.h * c.height;
  g.save();
  g.translate(s.x * c.width + bw / 2, s.y * c.height + bh / 2);
  g.rotate((s.turn * Math.PI) / 180);
  const [iw, ih] = s.turn % 180 ? [bh, bw] : [bw, bh];
  g.drawImage(img, -iw / 2, -ih / 2, iw, ih);
  g.restore();
}

function thumbnail(c: HTMLCanvasElement): string {
  const s = 300 / Math.max(c.width, c.height);
  const t = document.createElement("canvas");
  t.width = Math.round(c.width * s);
  t.height = Math.round(c.height * s);
  t.getContext("2d")!.drawImage(c, 0, 0, t.width, t.height);
  return t.toDataURL("image/jpeg", 0.75);
}

// ---------------------------------------------------------------- camera

const CONFIDENT = 0.6; // detection confidence needed to auto-capture
const STEADY_FRAMES = 6; // ~0.9 s of holding still
const STEADY_MOVE = 0.012; // max corner movement between frames, as a share of the frame's diagonal
const NEXT_PAGE_MOVE = 0.08; // after a capture, how much the page must change before the next auto-capture

let stream: MediaStream | null = null;
let track: MediaStreamTrack | null = null;
let loop = 0;
let auto = true;
let torchOn = false;
let phase: "search" | "wait-next" = "search";
let stable = 0;
let lastQuad: Quad | null = null;
let shownQuad: Quad | null = null;
let capturedQuad: Quad | null = null;
let lastCaptureAt = 0;
let capturing = false;
let cameraUnavailable = !navigator.mediaDevices?.getUserMedia;

async function openCamera() {
  if (cameraUnavailable) {
    ui.nativeCamera.click();
    return;
  }
  show("camera");
  hint("Starting the camera…");
  ring(0);
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" }, width: { ideal: 3840 }, height: { ideal: 2160 } },
    });
  } catch (err) {
    cameraUnavailable = true;
    show(pages.length ? "review" : "start");
    const denied = err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "SecurityError");
    toast(
      denied
        ? "Camera access was blocked. Tap Start scanning again to use your phone's camera app instead, or allow camera access in your browser settings."
        : "Couldn't open the camera here. Tap Start scanning again to use your phone's camera app.",
      "error",
    );
    return;
  }
  if (screen !== "camera") return closeCamera(); // closed while starting
  track = stream.getVideoTracks()[0] ?? null;
  ui.video.srcObject = stream;
  try { await ui.video.play(); } catch { /* autoplay with muted+playsinline normally works */ }

  const caps = (track?.getCapabilities?.() ?? {}) as MediaTrackCapabilities & { torch?: boolean };
  ui.torchBtn.hidden = !caps.torch;
  torchOn = false;
  ui.torchBtn.setAttribute("aria-pressed", "false");

  phase = "search";
  stable = 0;
  lastQuad = shownQuad = null;
  updateStack();
  hint(auto ? "Looking for a page…" : "Tap the button to capture");
  clearTimeout(loop);
  loop = window.setTimeout(tick, 200);
}

function closeCamera() {
  clearTimeout(loop);
  loop = 0;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  track = null;
  ui.video.srcObject = null;
}

function tick() {
  if (screen !== "camera" || !stream) return;
  if (!capturing && ui.video.readyState >= 2) {
    const det = findPageIn(ui.video, 240);
    onDetection(det && det.confidence >= 0.35 ? det : null);
  }
  loop = window.setTimeout(tick, 140);
}

const maxMove = (a: Quad, b: Quad) => Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y)));

function onDetection(det: { quad: Quad; confidence: number } | null) {
  const diag = Math.hypot(ui.video.videoWidth, ui.video.videoHeight) || 1;
  // Smooth the outline on screen so it doesn't jitter, but jump when the page really moved.
  if (det) shownQuad = shownQuad && maxMove(shownQuad, det.quad) < diag * 0.05
    ? (shownQuad.map((p, i) => ({ x: p.x * 0.45 + det.quad[i].x * 0.55, y: p.y * 0.45 + det.quad[i].y * 0.55 })) as Quad)
    : det.quad;
  else shownQuad = null;
  drawOutline(shownQuad, !!det && det.confidence >= CONFIDENT);

  if (phase === "wait-next") {
    const changed = !det || (capturedQuad !== null && maxMove(det.quad, capturedQuad) > diag * NEXT_PAGE_MOVE);
    if (changed && performance.now() - lastCaptureAt > 1200) {
      phase = "search";
      capturedQuad = null;
    } else {
      hint("Got it. Place the next page", true);
      ring(0);
      return;
    }
  }

  if (!det) {
    stable = 0;
    lastQuad = null;
    ring(0);
    hint(auto ? "Looking for a page…" : "Tap the button to capture");
    return;
  }
  if (!auto) {
    hint("Tap the button to capture", det.confidence >= CONFIDENT);
    ring(0);
    return;
  }
  if (det.confidence < CONFIDENT) {
    stable = 0;
    lastQuad = det.quad;
    ring(0);
    hint("Fit the whole page in view");
    return;
  }
  stable = lastQuad && maxMove(det.quad, lastQuad) < diag * STEADY_MOVE ? stable + 1 : 1;
  lastQuad = det.quad;
  ring(stable / STEADY_FRAMES);
  hint("Hold steady…", true);
  if (stable >= STEADY_FRAMES) void capture(det.quad);
}

/** Takes the current camera frame as a page. */
async function capture(liveQuad: Quad | null) {
  if (capturing || !stream) return;
  const vw = ui.video.videoWidth, vh = ui.video.videoHeight;
  if (!vw || !vh) return;
  capturing = true;
  ui.flash.classList.remove("on");
  void ui.flash.offsetWidth;
  ui.flash.classList.add("on");
  navigator.vibrate?.(25);

  const scale = Math.min(1, 2400 / Math.max(vw, vh));
  const frame = document.createElement("canvas");
  frame.width = Math.round(vw * scale);
  frame.height = Math.round(vh * scale);
  const g = frame.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(ui.video, 0, 0, frame.width, frame.height);
  const hintQuad = (liveQuad ?? shownQuad)?.map((p) => ({ x: p.x * scale, y: p.y * scale })) as Quad | undefined;

  phase = "wait-next";
  capturedQuad = liveQuad ?? shownQuad;
  lastCaptureAt = performance.now();
  stable = 0;
  ring(0);
  const wasRetake = retakeIndex !== null;
  capturing = false;

  try {
    await enqueue(() => addFromCanvas(frame, hintQuad ?? null));
  } catch {
    toast("That page couldn't be processed. Try again.", "error");
  }
  if (wasRetake) {
    closeCamera();
    renderReview();
    show("review");
  }
}

function hint(text: string, ok = false) {
  if (ui.camHint.textContent !== text) ui.camHint.textContent = text;
  ui.camHint.dataset.tone = ok ? "ok" : "";
}

function ring(fraction: number) {
  const c = 207.3; // circumference of r=33
  ui.shutterRing.style.strokeDashoffset = String(c * (1 - Math.max(0, Math.min(1, fraction))));
}

function updateStack() {
  const done = pages.filter((p) => p.thumb);
  const last = done[done.length - 1];
  const any = pages.length > 0;
  ui.stackBtn.hidden = !any;
  ui.camDone.hidden = !any;
  if (last && ui.stackImg.src !== last.thumb) {
    ui.stackImg.src = last.thumb;
    ui.stackBtn.classList.remove("bump");
    void ui.stackBtn.offsetWidth;
    ui.stackBtn.classList.add("bump");
  }
  ui.stackCount.textContent = String(pages.length);
}

/** Draws the detected outline over the video (which is shown with object-fit: cover). */
function drawOutline(quad: Quad | null, confident: boolean) {
  const c = ui.overlay;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cw = c.clientWidth, ch = c.clientHeight;
  if (c.width !== Math.round(cw * dpr) || c.height !== Math.round(ch * dpr)) {
    c.width = Math.round(cw * dpr);
    c.height = Math.round(ch * dpr);
  }
  const g = c.getContext("2d")!;
  g.clearRect(0, 0, c.width, c.height);
  if (!quad) return;
  const vw = ui.video.videoWidth, vh = ui.video.videoHeight;
  const s = Math.max(cw / vw, ch / vh);
  const ox = (cw - vw * s) / 2, oy = (ch - vh * s) / 2;
  const pts = quad.map((p) => ({ x: (p.x * s + ox) * dpr, y: (p.y * s + oy) * dpr }));
  g.beginPath();
  pts.forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)));
  g.closePath();
  g.fillStyle = confident ? "rgba(16, 185, 129, 0.2)" : "rgba(245, 158, 11, 0.14)";
  g.fill();
  g.lineWidth = 3 * dpr;
  g.lineJoin = "round";
  g.strokeStyle = confident ? "#10b981" : "#f59e0b";
  g.setLineDash(confident ? [] : [10 * dpr, 8 * dpr]);
  g.stroke();
  g.setLineDash([]);
  for (const p of pts) {
    g.beginPath();
    g.arc(p.x, p.y, 6 * dpr, 0, Math.PI * 2);
    g.fillStyle = confident ? "#10b981" : "#f59e0b";
    g.fill();
  }
}

ui.startBtn.addEventListener("click", () => void openCamera());
ui.shutter.addEventListener("click", () => void capture(shownQuad));
ui.autoBtn.addEventListener("click", () => {
  auto = !auto;
  ui.autoBtn.setAttribute("aria-pressed", String(auto));
  ui.autoBtn.textContent = auto ? "Auto" : "Manual";
  stable = 0;
  ring(0);
  toast(auto ? "Auto capture on: hold the phone steady over a page." : "Manual: tap the round button to capture.");
});
ui.torchBtn.addEventListener("click", async () => {
  if (!track) return;
  try {
    torchOn = !torchOn;
    await track.applyConstraints({ advanced: [{ torch: torchOn } as MediaTrackConstraintSet] });
    ui.torchBtn.setAttribute("aria-pressed", String(torchOn));
  } catch {
    torchOn = false;
    ui.torchBtn.hidden = true;
  }
});
ui.camClose.addEventListener("click", () => {
  closeCamera();
  retakeIndex = null;
  renderReview();
  show(pages.length ? "review" : "start");
});
const toReview = () => {
  closeCamera();
  renderReview();
  show("review");
};
ui.camDone.addEventListener("click", toReview);
ui.stackBtn.addEventListener("click", toReview);

// Pause the camera when the page is hidden (another app, screen off); resume when it's back.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) closeCamera();
  else if (screen === "camera" && !stream) void openCamera();
});

// ---------------------------------------------------------------- photos from the library / camera app

async function importFiles(files: File[]) {
  const images = files.filter((f) => f.type.startsWith("image/") || /\.(jpe?g|png|heic|heif|webp)$/i.test(f.name));
  if (!images.length) return;
  renderReview();
  show("review");
  for (const f of images) {
    try {
      await enqueue(async () => addFromCanvas(await loadPhoto(f), null));
    } catch {
      toast(`${f.name || "A photo"} couldn't be opened.`, "error");
    }
    renderReview();
  }
}
ui.library.addEventListener("change", () => {
  const files = Array.from(ui.library.files ?? []);
  ui.library.value = "";
  void importFiles(files);
});
ui.nativeCamera.addEventListener("change", () => {
  const files = Array.from(ui.nativeCamera.files ?? []);
  ui.nativeCamera.value = "";
  void importFiles(files);
});

// ---------------------------------------------------------------- review

const ICON = {
  left: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>',
  right: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>',
  remove: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 11v6M14 11v6M7 7l1 13h8l1-13M9 7V4h6v3"/></svg>',
};

function renderReview() {
  ui.pages.innerHTML = "";
  pages.forEach((p, i) => {
    const li = document.createElement("li");
    li.className = "ph-page";
    li.dataset.id = String(p.id);
    li.innerHTML = `
      <button type="button" class="ph-page-open" aria-label="Edit page ${i + 1}">
        ${p.thumb ? `<img alt="Page ${i + 1}" src="${p.thumb}">` : ""}
        <b>${i + 1}</b>${p.busy ? '<span class="busy">Processing…</span>' : ""}
      </button>
      <div class="ph-page-tools">
        <button type="button" data-act="left" aria-label="Move page ${i + 1} earlier" ${i === 0 ? "disabled" : ""}>${ICON.left}</button>
        <button type="button" data-act="right" aria-label="Move page ${i + 1} later" ${i === pages.length - 1 ? "disabled" : ""}>${ICON.right}</button>
        <button type="button" data-act="remove" class="danger" aria-label="Delete page ${i + 1}">${ICON.remove}</button>
      </div>`;
    li.querySelector(".ph-page-open")!.addEventListener("click", () => void openEditor(p));
    li.querySelectorAll<HTMLButtonElement>("[data-act]").forEach((b) =>
      b.addEventListener("click", () => {
        const at = pages.indexOf(p);
        if (b.dataset.act === "remove") {
          if (!confirm(`Delete page ${at + 1}?`)) return;
          pages.splice(at, 1);
        } else {
          const to = at + (b.dataset.act === "left" ? -1 : 1);
          if (to < 0 || to >= pages.length) return;
          [pages[at], pages[to]] = [pages[to], pages[at]];
        }
        renderReview();
      }),
    );
    ui.pages.append(li);
  });
  paintReview();
}

/** Updates titles and buttons without rebuilding the list (and tiles whose image just finished). */
function paintReview() {
  const n = pages.length;
  ui.reviewTitle.textContent = n ? `${n} page${n === 1 ? "" : "s"}` : "No pages yet";
  const busy = pages.some((p) => p.busy);
  ui.sendBtn.disabled = n === 0 || busy;
  ui.sendBtn.textContent = busy ? "Processing…" : n ? `Send ${n} page${n === 1 ? "" : "s"} to Outlook` : "Send to Outlook";
  for (const li of Array.from(ui.pages.children) as HTMLLIElement[]) {
    const p = pages.find((x) => String(x.id) === li.dataset.id);
    if (!p) continue;
    const open = li.querySelector(".ph-page-open")!;
    const img = open.querySelector("img");
    if (p.thumb && (!img || img.src !== p.thumb)) {
      const el = img ?? document.createElement("img");
      el.alt = `Page ${pages.indexOf(p) + 1}`;
      el.src = p.thumb;
      if (!img) open.prepend(el);
    }
    const spin = open.querySelector(".busy");
    if (p.busy && !spin) open.insertAdjacentHTML("beforeend", '<span class="busy">Processing…</span>');
    if (!p.busy && spin) spin.remove();
  }
}

ui.addMore.addEventListener("click", () => void openCamera());

// ---------------------------------------------------------------- editor (one page)

let editing: Page | null = null;
let editPhoto: HTMLCanvasElement | null = null;

async function openEditor(page: Page) {
  editing = page;
  show("editor");
  setMode("result");
  ui.edTitle.textContent = `Page ${pages.indexOf(page) + 1}`;
  ui.working.hidden = false;
  await work; // let any processing of this page finish first
  editPhoto = await loadPhoto(page.photo);
  await redraw(false);
}

/** Re-renders the page being edited; saves the result to the page when `save`. */
async function redraw(save = true) {
  if (!editing || !editPhoto) return;
  const page = editing;
  ui.working.hidden = false;
  setLooks(page.look);
  const out = save
    ? await enqueue(() => renderPage(page, editPhoto!))
    : await (async () => {
        await nextFrame();
        return compose(page, editPhoto!, placing === null);
      })();
  if (editing !== page) return;
  ui.view.className = "";
  ui.view.style.width = ui.view.style.height = "";
  ui.view.width = out.width;
  ui.view.height = out.height;
  ui.view.getContext("2d")!.drawImage(out, 0, 0);
  ui.working.hidden = true;
}

function setLooks(look: Look) {
  for (const b of ui.resultTools.querySelectorAll<HTMLButtonElement>("[data-look]")) b.setAttribute("aria-pressed", String(b.dataset.look === look));
}

function setMode(mode: "result" | "crop" | "place") {
  ui.resultTools.hidden = mode !== "result";
  ui.cropTools.hidden = mode !== "crop";
  ui.placeTools.hidden = mode !== "place";
  if (mode !== "place") {
    placing = null;
    ui.sigBox.hidden = true;
  }
}

function closeEditor() {
  setMode("result");
  editing = null;
  editPhoto = null;
  cropQuad = null;
  renderReview();
  show("review");
}

for (const b of ui.resultTools.querySelectorAll<HTMLButtonElement>("[data-look]")) {
  b.addEventListener("click", () => {
    if (!editing || editing.look === b.dataset.look) return;
    editing.look = lastLook = b.dataset.look as Look;
    void redraw();
  });
}
ui.rotateBtn.addEventListener("click", () => {
  if (!editing) return;
  editing.turns = (editing.turns + 1) % 4;
  const s = editing.sig;
  if (s) {
    // Keep it on the same spot of the page: a quarter turn clockwise.
    const { x, y, w, h } = s;
    Object.assign(s, { x: 1 - y - h, y: x, w: h, h: w, turn: (s.turn + 90) % 360 });
  }
  void redraw();
});
ui.retakeBtn.addEventListener("click", () => {
  if (!editing) return;
  retakeIndex = pages.indexOf(editing);
  editing = null;
  editPhoto = null;
  void openCamera();
});
ui.edDelete.addEventListener("click", () => {
  if (!editing) return;
  const at = pages.indexOf(editing);
  if (!confirm(`Delete page ${at + 1}?`)) return;
  pages.splice(at, 1);
  closeEditor();
});
ui.edDone.addEventListener("click", closeEditor);
ui.edBack.addEventListener("click", closeEditor);

// ---------- signature ----------

const SIGNATURE_KEY = "scan2pdf-signature";
let placing: Signature | null = null;
let pad: SignaturePad | null = null;

function savedSignature(): { src: string; aspect: number } | null {
  try {
    return JSON.parse(localStorage.getItem(SIGNATURE_KEY) ?? "null");
  } catch {
    return null;
  }
}

ui.signBtn.addEventListener("click", () => {
  if (!editing) return;
  if (editing.sig || savedSignature()) void startPlacing();
  else openPad();
});

function openPad() {
  ui.sigSheet.hidden = false;
  pad ??= createSignaturePad(ui.sigPad, () => (ui.sigPadOk.disabled = !!pad?.isEmpty()));
  pad.clear();
}
ui.sigPadClear.addEventListener("click", () => pad?.clear());
ui.sigPadCancel.addEventListener("click", () => (ui.sigSheet.hidden = true));
ui.sigPadOk.addEventListener("click", () => {
  const sig = pad?.toPng();
  ui.sigSheet.hidden = true;
  if (!sig || !editing) return;
  try {
    localStorage.setItem(SIGNATURE_KEY, JSON.stringify(sig));
  } catch {
    /* used now, just not remembered */
  }
  if (editing.sig) editing.sig = undefined; // replaced by the new one
  void startPlacing();
});
ui.sigRedraw.addEventListener("click", openPad);

/** Shows the page without its signature, with the signature as a box to drag. */
async function startPlacing() {
  if (!editing || !editPhoto) return;
  const saved = savedSignature();
  const existing = editing.sig;
  if (!existing && !saved) return openPad();
  setMode("place");
  placing = existing ? { ...existing } : { src: saved!.src, x: 0, y: 0, w: 0, h: 0, turn: 0 };
  await redraw(false); // draws the page without the signature (placing is set)
  if (!placing) return;
  if (!existing) {
    const r = ui.view.getBoundingClientRect();
    const w = 0.42;
    const h = (w * r.width) / r.height / saved!.aspect;
    Object.assign(placing, { w, h, x: 0.55 - w / 2, y: Math.min(1 - h, 0.8 - h / 2) });
  }
  ui.sigImg.src = placing.src;
  ui.sigBox.hidden = false;
  layoutSig();
}

function layoutSig() {
  if (!placing) return;
  const stage = ui.stage.getBoundingClientRect();
  const r = ui.view.getBoundingClientRect();
  const bw = placing.w * r.width;
  const bh = placing.h * r.height;
  Object.assign(ui.sigBox.style, {
    left: `${r.left - stage.left + placing.x * r.width}px`,
    top: `${r.top - stage.top + placing.y * r.height}px`,
    width: `${bw}px`,
    height: `${bh}px`,
  });
  const [iw, ih] = placing.turn % 180 ? [bh, bw] : [bw, bh];
  Object.assign(ui.sigImg.style, { width: `${iw}px`, height: `${ih}px`, transform: `translate(-50%, -50%) rotate(${placing.turn}deg)` });
}
window.addEventListener("resize", layoutSig);

ui.sigBox.addEventListener("pointerdown", (e) => {
  if (!placing) return;
  e.preventDefault();
  const resizing = e.target === ui.sigGrip;
  const r = ui.view.getBoundingClientRect();
  const start = { x: e.clientX, y: e.clientY };
  const orig = { ...placing };
  const aspect = (orig.w * r.width) / (orig.h * r.height);
  ui.sigBox.setPointerCapture(e.pointerId);
  const move = (ev: PointerEvent) => {
    if (!placing) return;
    const dx = (ev.clientX - start.x) / r.width;
    const dy = (ev.clientY - start.y) / r.height;
    if (resizing) {
      placing.w = Math.max(0.08, Math.min(1 - placing.x, orig.w + dx));
      placing.h = (placing.w * r.width) / aspect / r.height;
      if (placing.y + placing.h > 1) {
        placing.h = 1 - placing.y;
        placing.w = (placing.h * r.height * aspect) / r.width;
      }
    } else {
      placing.x = Math.max(0, Math.min(1 - placing.w, orig.x + dx));
      placing.y = Math.max(0, Math.min(1 - placing.h, orig.y + dy));
    }
    layoutSig();
  };
  const up = () => {
    ui.sigBox.removeEventListener("pointermove", move);
    ui.sigBox.removeEventListener("pointerup", up);
    ui.sigBox.removeEventListener("pointercancel", up);
  };
  ui.sigBox.addEventListener("pointermove", move);
  ui.sigBox.addEventListener("pointerup", up);
  ui.sigBox.addEventListener("pointercancel", up);
});

ui.sigPlaced.addEventListener("click", () => {
  if (!editing || !placing) return;
  editing.sig = placing;
  setMode("result");
  void redraw();
});
ui.sigRemove.addEventListener("click", () => {
  if (!editing) return;
  editing.sig = undefined;
  setMode("result");
  void redraw();
});

// ---------- adjust edges ----------

let cropQuad: Quad | null = null;
let cropScale = 1;
let dragging = -1;

ui.edgesBtn.addEventListener("click", () => {
  if (!editing || !editPhoto) return;
  cropQuad = editing.quad.map((p) => ({ ...p })) as Quad;
  setMode("crop");
  drawCrop();
});
ui.wholeBtn.addEventListener("click", () => {
  if (!editPhoto) return;
  cropQuad = fullQuad(editPhoto);
  drawCrop();
});
ui.applyBtn.addEventListener("click", () => {
  if (!editing || !cropQuad) return;
  editing.quad = cropQuad;
  cropQuad = null;
  setMode("result");
  void redraw();
});

function drawCrop() {
  if (!editPhoto || !cropQuad) return;
  const photo = editPhoto;
  const box = ui.stage.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const fit = Math.min((box.width - 28) / photo.width, (box.height - 16) / photo.height);
  ui.view.className = "crop";
  ui.view.style.width = `${photo.width * fit}px`;
  ui.view.style.height = `${photo.height * fit}px`;
  ui.view.width = Math.round(photo.width * fit * dpr);
  ui.view.height = Math.round(photo.height * fit * dpr);
  cropScale = ui.view.width / photo.width;
  const g = ui.view.getContext("2d")!;
  const s = cropScale;
  g.drawImage(photo, 0, 0, ui.view.width, ui.view.height);
  g.save();
  g.fillStyle = "rgba(14, 27, 54, 0.55)";
  g.beginPath();
  g.rect(0, 0, ui.view.width, ui.view.height);
  g.moveTo(cropQuad[0].x * s, cropQuad[0].y * s);
  for (let i = 3; i >= 1; i--) g.lineTo(cropQuad[i].x * s, cropQuad[i].y * s);
  g.closePath();
  g.fill("evenodd");
  g.restore();
  g.lineWidth = 2.5 * dpr;
  g.strokeStyle = "#10b981";
  g.beginPath();
  cropQuad.forEach((p, i) => (i ? g.lineTo(p.x * s, p.y * s) : g.moveTo(p.x * s, p.y * s)));
  g.closePath();
  g.stroke();
  for (const [i, p] of cropQuad.entries()) {
    g.beginPath();
    g.arc(p.x * s, p.y * s, (dragging === i ? 16 : 12) * dpr, 0, Math.PI * 2);
    g.fillStyle = dragging === i ? "rgba(16, 185, 129, 0.45)" : "rgba(255, 255, 255, 0.3)";
    g.fill();
    g.lineWidth = 3 * dpr;
    g.strokeStyle = "#fff";
    g.stroke();
  }
}

function photoPoint(e: PointerEvent): Point {
  const r = ui.view.getBoundingClientRect();
  const k = ui.view.width / r.width / cropScale;
  return {
    x: Math.max(0, Math.min(editPhoto!.width, (e.clientX - r.left) * k)),
    y: Math.max(0, Math.min(editPhoto!.height, (e.clientY - r.top) * k)),
  };
}
ui.view.addEventListener("pointerdown", (e) => {
  if (!cropQuad || !editPhoto) return;
  const p = photoPoint(e);
  const reach = (44 * editPhoto.width) / ui.view.getBoundingClientRect().width;
  let best = -1, bestD = reach;
  cropQuad.forEach((c, i) => {
    const d = Math.hypot(c.x - p.x, c.y - p.y);
    if (d < bestD) { bestD = d; best = i; }
  });
  if (best < 0) return;
  dragging = best;
  ui.view.setPointerCapture(e.pointerId);
  drawCrop();
});
ui.view.addEventListener("pointermove", (e) => {
  if (dragging < 0 || !cropQuad) return;
  cropQuad[dragging] = photoPoint(e);
  drawCrop();
});
const endDrag = () => {
  if (dragging < 0) return;
  dragging = -1;
  drawCrop();
};
ui.view.addEventListener("pointerup", endDrag);
ui.view.addEventListener("pointercancel", endDrag);
window.addEventListener("resize", () => {
  if (cropQuad) drawCrop();
});

// ---------------------------------------------------------------- sending

async function sendAll() {
  if (!link || !pages.length) return;
  await work;
  const total = pages.length;
  show("sending");
  let sent = 0;
  while (pages.length) {
    const page = pages[0];
    ui.sendingText.textContent = `Page ${sent + 1} of ${total}`;
    ui.sendingBar.style.width = `${(sent / total) * 100}%`;
    ui.sendingBar.parentElement!.setAttribute("aria-valuenow", String(Math.round((sent / total) * 100)));
    try {
      await sendPage(link, page.result!);
    } catch (err) {
      if (err instanceof PhoneApiError && err.status === 410) return expired();
      try {
        await new Promise((r) => setTimeout(r, 1200)); // one retry for a dropped connection
        await sendPage(link, page.result!);
      } catch (err2) {
        renderReview();
        show("review");
        toast(`${sent ? `${sent} sent. ` : ""}${err2 instanceof Error ? err2.message : "Couldn't send a page."} Tap Send to try the rest again.`, "error");
        return;
      }
    }
    pages.shift();
    sent++;
  }
  ui.sendingBar.style.width = "100%";
  // No "done" signal: Outlook keeps its phone box open, so "Scan more pages" can send another batch.
  ui.finishedText.textContent = `${sent} page${sent === 1 ? " is" : "s are"} in Outlook now. You can close this page, or scan more.`;
  show("finished");
}

ui.sendBtn.addEventListener("click", () => void sendAll());
ui.moreBtn.addEventListener("click", () => void openCamera());

// Warn before leaving with pages that haven't been sent.
window.addEventListener("beforeunload", (e) => {
  if (pages.length) e.preventDefault();
});

void connect();
