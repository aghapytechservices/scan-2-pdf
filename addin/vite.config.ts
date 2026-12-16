import { defineConfig, type Plugin } from "vite";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "node:path";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";

// Dev certs created by `npm run certs` (office-addin-dev-certs). Outlook requires HTTPS.
const certDir = resolve(homedir(), ".office-addin-dev-certs");
const https =
  existsSync(resolve(certDir, "localhost.crt"))
    ? {
        cert: readFileSync(resolve(certDir, "localhost.crt")),
        key: readFileSync(resolve(certDir, "localhost.key")),
        ca: readFileSync(resolve(certDir, "ca.crt")),
      }
    : undefined;

// Public URL the add-in is served from (written into dist/manifest.xml).
// Order: explicit ADDIN_URL → production domain on Vercel → this deployment's own URL (previews) → local dev.
const PRODUCTION_URL = "https://scan2pdf.aghapyts.com";
const addinUrl = (
  process.env.ADDIN_URL ??
  (process.env.VERCEL_ENV === "production"
    ? PRODUCTION_URL
    : process.env.VERCEL_URL
      ? `https://${process.env.VERCEL_URL}`
      : "https://localhost:3000")
).replace(/\/+$/, "");

/** Writes dist/manifest.xml with every https://localhost:3000 replaced by the hosting URL. */
function manifestPlugin(): Plugin {
  return {
    name: "addin-manifest",
    apply: "build",
    closeBundle() {
      const xml = readFileSync(resolve(__dirname, "manifest.xml"), "utf8").replaceAll("https://localhost:3000", addinUrl);
      writeFileSync(resolve(__dirname, "dist/manifest.xml"), xml);
      console.log(`manifest.xml → ${addinUrl}`);
    },
  };
}

/**
 * Text recognition runs in the browser with tesseract.js. Its worker, engine and English data are
 * served from this site (/ocr/) rather than a CDN, so scans never leave the computer and nothing
 * else is contacted. Copied from node_modules into public/ocr (git-ignored) for dev and build.
 */
function ocrAssetsPlugin(): Plugin {
  const files: [string, string][] = [
    ["tesseract.js/dist/worker.min.js", "worker.min.js"],
    ["tesseract.js-core/tesseract-core-simd-lstm.wasm.js", "tesseract-core-simd-lstm.wasm.js"],
    ["tesseract.js-core/tesseract-core-lstm.wasm.js", "tesseract-core-lstm.wasm.js"],
    ["@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz", "eng.traineddata.gz"],
  ];
  return {
    name: "ocr-assets",
    buildStart() {
      const out = resolve(__dirname, "public/ocr");
      mkdirSync(out, { recursive: true });
      for (const [from, to] of files) copyFileSync(resolve(__dirname, "node_modules", from), resolve(out, to));
    },
  };
}

/** Public pages: preload the main (latin) font files so text renders sooner. Skips the add-in's own pages. */
function preloadFontsPlugin(): Plugin {
  return {
    name: "preload-fonts",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        if (!ctx.bundle || /taskpane|commands/.test(ctx.filename)) return html;
        // The phone page only uses the body font.
        const wanted = /phone/.test(ctx.filename)
          ? /atkinson-hyperlegible-latin-(400|700)-normal/
          : /bricolage-grotesque-latin-standard-normal|atkinson-hyperlegible-latin-(400|700)-normal/;
        const fonts = Object.keys(ctx.bundle).filter((f) => f.endsWith(".woff2") && wanted.test(f));
        return {
          html,
          tags: fonts.map((f) => ({
            tag: "link",
            attrs: { rel: "preload", as: "font", type: "font/woff2", href: `/${f}`, crossorigin: "" },
            injectTo: "head-prepend" as const,
          })),
        };
      },
    },
  };
}

export default defineConfig({
  plugins: [ocrAssetsPlugin(), tailwindcss(), manifestPlugin(), preloadFontsPlugin()],
  server: { port: 3000, strictPort: true, https },
  preview: { port: 3000, strictPort: true, https },
  build: {
    rollupOptions: {
      input: {
        index: resolve(__dirname, "index.html"),
        privacy: resolve(__dirname, "privacy.html"),
        terms: resolve(__dirname, "terms.html"),
        support: resolve(__dirname, "support.html"),
        taskpane: resolve(__dirname, "taskpane.html"),
        commands: resolve(__dirname, "commands.html"),
        phone: resolve(__dirname, "phone.html"),
      },
    },
  },
});
