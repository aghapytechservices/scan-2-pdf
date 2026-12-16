// Black boxes and signatures on a page, edited over the full-size preview.
// Positions are fractions of the page as shown upright, so they don't depend on the preview's size.

import type { PageImage, Rect, Stamp } from "./pdf";

export type Tool = "none" | "hide";

interface Options {
  layer: HTMLElement; // positioned exactly over the page image
  onChange: () => void;
}

const MIN = 0.01;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function createMarkup({ layer, onChange }: Options) {
  let page: PageImage | null = null;
  let tool: Tool = "none";
  let selected: Rect | null = null;
  /** Boxes found by the private-details check, drawn dashed until accepted. */
  let suggested: Rect[] = [];

  const frac = (e: PointerEvent) => {
    const r = layer.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };

  function draw() {
    layer.replaceChildren();
    layer.style.cursor = tool === "hide" ? "crosshair" : "default";
    if (!page) return;
    for (const r of page.stamps) layer.append(item(r, "stamp"));
    for (const r of page.hide) layer.append(item(r, "hide"));
  }

  function item(r: Rect | Stamp, kind: "hide" | "stamp") {
    const div = document.createElement("div");
    const isSel = r === selected;
    const isSuggested = suggested.includes(r);
    div.className =
      "mk absolute touch-none " +
      (kind === "hide"
        ? isSuggested
          ? "bg-black/75 outline-2 outline-dashed outline-amber-400"
          : "bg-black"
        : "outline-1 outline-dashed outline-transparent hover:outline-blue-400") +
      (isSel ? " !outline-2 !outline-solid !outline-blue-500" : "");
    Object.assign(div.style, { left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%`, cursor: "move" });
    div.title = kind === "hide" ? (isSuggested ? "Found automatically. Drag to adjust, × to keep this visible." : "Blacked out. Drag to move.") : "Signature. Drag to move, drag the corner to resize.";
    if (kind === "stamp") {
      const img = document.createElement("img");
      img.src = (r as Stamp).src;
      img.alt = "Signature";
      img.draggable = false;
      img.className = "pointer-events-none absolute left-1/2 top-1/2 max-w-none select-none";
      div.append(img);
      fitStamp(img, r as Stamp);
    }
    // Delete
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "×";
    del.title = kind === "hide" ? "Remove this black box" : "Remove signature";
    del.className = "absolute -right-2.5 -top-2.5 grid h-5 w-5 place-items-center rounded-full bg-red-600 text-xs font-bold leading-none text-white shadow ring-1 ring-white";
    del.addEventListener("pointerdown", (e) => e.stopPropagation());
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!page) return;
      if (kind === "hide") page.hide = page.hide.filter((x) => x !== r);
      else page.stamps = page.stamps.filter((x) => x !== r);
      suggested = suggested.filter((x) => x !== r);
      selected = null;
      changed();
    });
    // Resize handle
    const grip = document.createElement("span");
    grip.className = "absolute -bottom-1.5 -right-1.5 h-3 w-3 cursor-nwse-resize rounded-sm bg-blue-500 ring-1 ring-white";
    grip.title = "Resize";
    div.append(del, grip);

    div.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      e.preventDefault();
      selected = r;
      const resizing = e.target === grip;
      const start = frac(e);
      const orig = { ...r };
      const aspect = kind === "stamp" ? (r.w / r.h) * (layer.clientWidth / layer.clientHeight) : 0;
      div.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent) => {
        const p = frac(ev);
        const dx = p.x - start.x;
        const dy = p.y - start.y;
        if (resizing) {
          r.w = clamp(orig.w + dx, MIN, 1 - r.x);
          r.h = aspect ? (r.w * (layer.clientWidth / layer.clientHeight)) / aspect : clamp(orig.h + dy, MIN, 1 - r.y);
          if (r.y + r.h > 1) {
            r.h = 1 - r.y;
            if (aspect) r.w = (r.h * aspect) / (layer.clientWidth / layer.clientHeight);
          }
        } else {
          r.x = clamp(orig.x + dx, 0, 1 - r.w);
          r.y = clamp(orig.y + dy, 0, 1 - r.h);
        }
        Object.assign(div.style, { left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` });
        const img = div.querySelector("img");
        if (img) fitStamp(img, r as Stamp);
      };
      const up = () => {
        div.removeEventListener("pointermove", move);
        div.removeEventListener("pointerup", up);
        div.removeEventListener("pointercancel", up);
        suggested = suggested.filter((x) => x !== r); // touched: it's the user's box now
        changed();
      };
      div.addEventListener("pointermove", move);
      div.addEventListener("pointerup", up);
      div.addEventListener("pointercancel", up);
    });
    return div;
  }

  /** A signature turned with its page is drawn rotated inside its (swapped) box. */
  function fitStamp(img: HTMLImageElement, s: Stamp) {
    const turn = s.turn ?? 0;
    const bw = s.w * layer.clientWidth;
    const bh = s.h * layer.clientHeight;
    const [iw, ih] = turn % 180 ? [bh, bw] : [bw, bh];
    Object.assign(img.style, { width: `${iw}px`, height: `${ih}px`, transform: `translate(-50%, -50%) rotate(${turn}deg)` });
  }

  // Drawing a new black box
  layer.addEventListener("pointerdown", (e) => {
    if (!page || tool !== "hide" || e.target !== layer) {
      if (e.target === layer && selected) {
        selected = null;
        draw();
      }
      return;
    }
    e.preventDefault();
    layer.setPointerCapture(e.pointerId);
    const start = frac(e);
    const r: Rect = { x: start.x, y: start.y, w: 0, h: 0 };
    const ghost = document.createElement("div");
    ghost.className = "absolute bg-black/70 outline-1 outline-blue-500";
    layer.append(ghost);
    const move = (ev: PointerEvent) => {
      const p = frac(ev);
      r.x = clamp(Math.min(start.x, p.x), 0, 1);
      r.y = clamp(Math.min(start.y, p.y), 0, 1);
      r.w = clamp(Math.abs(p.x - start.x), 0, 1 - r.x);
      r.h = clamp(Math.abs(p.y - start.y), 0, 1 - r.y);
      Object.assign(ghost.style, { left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` });
    };
    const up = () => {
      layer.removeEventListener("pointermove", move);
      layer.removeEventListener("pointerup", up);
      layer.removeEventListener("pointercancel", up);
      ghost.remove();
      if (page && r.w > MIN && r.h > MIN / 2) {
        page.hide.push(r);
        selected = r;
        changed();
      }
    };
    layer.addEventListener("pointermove", move);
    layer.addEventListener("pointerup", up);
    layer.addEventListener("pointercancel", up);
  });

  // Keyboard: Delete removes the selected box or signature.
  document.addEventListener("keydown", (e) => {
    if (!page || !selected || !(e.key === "Delete" || e.key === "Backspace")) return;
    if ((e.target as HTMLElement)?.closest("input,textarea")) return;
    page.hide = page.hide.filter((x) => x !== selected);
    page.stamps = page.stamps.filter((x) => x !== selected);
    selected = null;
    e.preventDefault();
    changed();
  });

  function changed() {
    if (page) page.version++;
    draw();
    onChange();
  }

  return {
    show(p: PageImage | null) {
      if (p !== page) {
        selected = null;
        suggested = suggested.filter((r) => p?.hide.includes(r));
      }
      page = p;
      draw();
    },
    setTool(t: Tool) {
      tool = t;
      draw();
    },
    get tool() {
      return tool;
    },
    /** Adds a signature centered low on the page; returns it so the caller can select it. */
    addStamp(src: string, aspect: number) {
      if (!page) return;
      const pageAspect = layer.clientWidth / Math.max(1, layer.clientHeight);
      const w = 0.3;
      const h = (w * pageAspect) / aspect;
      const s: Stamp = { src, x: 0.6 - w / 2, y: clamp(0.78 - h / 2, 0, 1 - h), w, h };
      page.stamps.push(s);
      selected = s;
      changed();
    },
    markSuggested(rects: Rect[]) {
      suggested.push(...rects);
      draw();
    },
    redraw: draw,
  };
}
