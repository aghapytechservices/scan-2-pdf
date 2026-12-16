// A signature pad: draw with a mouse, pen or finger. Shared by the Outlook panel and the phone page.

export interface SignaturePad {
  clear(): void;
  isEmpty(): boolean;
  /** The signature cropped to its ink, as a transparent PNG data URL, with its width/height ratio. */
  toPng(): { src: string; aspect: number } | null;
  destroy(): void;
}

export function createSignaturePad(canvas: HTMLCanvasElement, onChange?: () => void, ink = "#0b1f4d"): SignaturePad {
  const ctx = canvas.getContext("2d")!;
  let strokes = 0;
  let last: { x: number; y: number; w: number } | null = null;
  let lastTime = 0;

  const fit = () => {
    const r = canvas.getBoundingClientRect();
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    const w = Math.round(r.width * dpr);
    const h = Math.round(r.height * dpr);
    if (canvas.width === w && canvas.height === h) return;
    canvas.width = w;
    canvas.height = h;
    strokes = 0;
    onChange?.();
  };
  fit();
  const ro = new ResizeObserver(fit);
  ro.observe(canvas);

  const point = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * canvas.width, y: ((e.clientY - r.top) / r.height) * canvas.height };
  };
  const baseWidth = () => Math.max(2, canvas.width / 160);

  const down = (e: PointerEvent) => {
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    const p = point(e);
    last = { ...p, w: baseWidth() };
    lastTime = performance.now();
    ctx.fillStyle = ink;
    ctx.beginPath();
    ctx.arc(p.x, p.y, last.w / 2, 0, Math.PI * 2);
    ctx.fill();
  };
  const move = (e: PointerEvent) => {
    if (!last) return;
    e.preventDefault();
    const events = e.getCoalescedEvents?.() ?? [e];
    for (const ev of events) {
      const p = point(ev);
      const now = performance.now();
      const dist = Math.hypot(p.x - last.x, p.y - last.y);
      const speed = dist / Math.max(1, now - lastTime);
      // Faster strokes draw thinner, like a pen.
      const target = baseWidth() * (ev.pressure && ev.pointerType === "pen" ? 0.5 + ev.pressure : 1) * Math.max(0.45, 1.35 - speed * 0.35);
      const w: number = last.w * 0.7 + target * 0.3;
      ctx.strokeStyle = ink;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = w;
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      last = { ...p, w };
      lastTime = now;
    }
  };
  const up = () => {
    if (!last) return;
    last = null;
    strokes++;
    onChange?.();
  };

  canvas.style.touchAction = "none";
  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
  canvas.addEventListener("pointercancel", up);

  return {
    clear() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      strokes = 0;
      onChange?.();
    },
    isEmpty: () => strokes === 0,
    toPng() {
      if (!strokes) return null;
      const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let x0 = width,
        y0 = height,
        x1 = -1,
        y1 = -1;
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++)
          if (data[(y * width + x) * 4 + 3] > 10) {
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
          }
      if (x1 < 0) return null;
      const pad = Math.round(baseWidth() * 2);
      x0 = Math.max(0, x0 - pad);
      y0 = Math.max(0, y0 - pad);
      x1 = Math.min(width - 1, x1 + pad);
      y1 = Math.min(height - 1, y1 + pad);
      const out = document.createElement("canvas");
      out.width = x1 - x0 + 1;
      out.height = y1 - y0 + 1;
      out.getContext("2d")!.drawImage(canvas, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
      return { src: out.toDataURL("image/png"), aspect: out.width / out.height };
    },
    destroy() {
      ro.disconnect();
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      canvas.removeEventListener("pointercancel", up);
    },
  };
}
