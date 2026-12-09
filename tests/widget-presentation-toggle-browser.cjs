// Smoke test against an isolated ELIA WebGL directory, without publishing it.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const fs = require("node:fs/promises");
const path = require("node:path");
const assert = require("node:assert/strict");
const root = path.resolve(__dirname, "..");
const build = path.resolve(process.argv[2]);
const host = "https://widget.test";
const mime = { ".js": "text/javascript", ".html": "text/html", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm" };

(async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(build, "manifest.json"), "utf8"));
  assert.equal(manifest.presentationToggleVersion, 1);
  const browser = await chromium.launch({ channel: "msedge", args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  try {
    for (const [enabled, expectedFps] of [[false, 30], [true, 45]]) {
      const page = await browser.newPage();
      try {
        const errors = [];
        page.on("pageerror", e => errors.push(e.message));
        await page.addInitScript(() => {
          window.__nativeStarts = [];
          addEventListener("avatar3d-playback", ({ detail }) => {
            if (detail?.status === "started") window.__nativeStarts.push(detail);
          });
        });
        await page.route(host + "/**", async route => {
          const url = new URL(route.request().url());
          const p = url.pathname;
          if (p === "/api/v1/widget/config") {
            return route.fulfill({ json: { allowed_origins: ["*"], elia_playback_speed: 1.5, elia_presentation_enabled: enabled } });
          }
          const file = p.startsWith("/webgl/elia/") ? path.join(build, p.slice(12))
            : p === "/widget" ? path.join(root, "frontend/widget.html")
            : p.startsWith("/static/") ? path.join(root, "frontend", p.slice(8)) : path.join(root, p.slice(1));
          try { await route.fulfill({ body: await fs.readFile(file), contentType: mime[path.extname(file)] || "application/octet-stream" }); }
          catch { await route.fulfill({ status: 404 }); }
        });
        await page.goto(host + "/widget?avatar=elia&loop=0");
        await page.waitForFunction(() => window.__nativeStarts.length > 0, null, { timeout: 90000 });
        const fps = await page.evaluate(() => window.__nativeStarts[0].fps);
        assert.equal(fps, expectedFps);
        assert.deepEqual(errors, []);
        console.log(`PASS: presentation=${enabled}; Unity started event reported ${fps} FPS.`);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
