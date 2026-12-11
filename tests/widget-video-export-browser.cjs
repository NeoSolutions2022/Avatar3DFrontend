// Local, two-origin smoke test with the real checked-out ELIA WebGL/LFS build.
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { createReadStream, readFileSync, statSync, writeFileSync } = require("node:fs");
const { join, resolve, extname } = require("node:path");
const { once } = require("node:events");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = resolve(__dirname, "..");
const host = "127.0.0.1";
const mime = { ".js": "text/javascript", ".html": "text/html", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm", ".mp4": "video/mp4" };
const source = readFileSync(join(root, "webgl/elia/StreamingAssets/aprender.pose"));
const sourceFrames = [...source.toString("utf8").matchAll(/^# Frame: .*? - Body Keypoints\r?$/gm)].length;
let widgetOrigin, parentOrigin;
const platformApp = process.env.VIDEO_EXPORT_PLATFORM_APP;
const videoPath = process.env.VIDEO_EXPORT_TEST_FILE;
const longPosePath = process.env.VIDEO_EXPORT_LONG_POSE;
const modules = new Map();
if (platformApp && videoPath) {
  const { stripTypeScriptTypes } = require("node:module");
  for (const file of ["videoComposition", "videoTimedPose"]) {
    modules.set("/" + file + ".js", stripTypeScriptTypes(readFileSync(join(platformApp, file + ".ts"), "utf8"), { mode: "transform" }));
  }
}
function stream(res, file) {
  try {
    res.writeHead(200, { "Content-Type": mime[extname(file)] || "application/octet-stream", "Content-Length": statSync(file).size });
    createReadStream(file).pipe(res);
  } catch { res.writeHead(404).end(); }
}
function json(res, code, body) { res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(body)); }
const parent = createServer((req, res) => {
  if (modules.has(req.url)) return res.writeHead(200, { "Content-Type": "text/javascript" }).end(modules.get(req.url));
  if (videoPath && req.url === "/source.mp4") return stream(res, videoPath);
  if (longPosePath && req.url === "/documentary.pose") return stream(res, longPosePath);
  res.writeHead(200, { "Content-Type": "text/html" }).end('<!doctype html><title>Video QA</title><button type=button>Start</button><iframe style="width:480px;height:480px"></iframe>');
});
const widget = createServer((req, res) => {
  const p = new URL(req.url, widgetOrigin).pathname;
  if (p === "/api/v1/widget/config") return json(res, 200, {
    allowed_origins: [parentOrigin], export_origins: [parentOrigin],
    elia_presentation_enabled: true, elia_playback_speed: 1.5,
  });
  if (p === "/api/v1/mvp/sign") return json(res, 202, { task_id: "fixture" });
  if (p === "/api/v1/mvp/tasks/fixture") return json(res, 200, {
    pose: { content_url: "/api/v1/poses/fixture/content", fps: 24, frame_count: sourceFrames },
    palavras_encontradas: ["APRENDER.pose"],
  });
  if (p === "/api/v1/poses/fixture/content") return res.writeHead(200, { "Content-Length": source.length }).end(source);
  if (p === "/widget") return stream(res, join(root, "frontend/widget.html"));
  if (p.startsWith("/static/")) return stream(res, join(root, "frontend", p.slice(8)));
  if (p.startsWith("/webgl/")) return stream(res, join(root, p.slice(1)));
  res.writeHead(404).end();
});

(async () => {
  assert.ok(statSync(join(root, "webgl/elia/Build/elia.wasm")).size > 1e6, "Fetch ELIA LFS assets before this test.");
  for (const server of [widget, parent]) await once(server.listen(0, host), "listening");
  widgetOrigin = `http://${host}:${widget.address().port}`;
  parentOrigin = `http://${host}:${parent.address().port}`;
  const args = process.env.VIDEO_EXPORT_HARDWARE === "1"
    ? ["--enable-gpu", "--use-angle=d3d11", "--disable-software-rasterizer"]
    : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"];
  const browser = await chromium.launch({ channel: "msedge", args });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(parentOrigin);
    const result = await page.evaluate(async ({ widgetOrigin, longFrames, finishLong, exact }) => {
      const widget = document.querySelector("iframe");
      const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Sem ready do WebGL")), 120_000);
        addEventListener("message", (event) => {
          if (event.origin !== widgetOrigin || event.source !== widget.contentWindow) return;
          if (event.data?.type === "neotalk:ready") { clearTimeout(timer); resolve(event.data.capabilities); }
          if (event.data?.type === "neotalk:error") { clearTimeout(timer); reject(new Error(event.data.message)); }
        });
      });
      widget.src = widgetOrigin + "/widget?avatar=elia&export=1&background=%2310233f";
      const capabilities = await ready;
      let nextId = 0;
      const call = (name, payload = {}, transfer = []) => new Promise((resolve, reject) => {
        const requestId = "qa-" + ++nextId;
        const onReply = (event) => {
          const result = event.data;
          if (event.origin !== widgetOrigin || event.source !== widget.contentWindow || result?.requestId !== requestId) return;
          clearTimeout(timer); removeEventListener("message", onReply);
          if (result.error) reject(new Error(result.error));
          else resolve(result);
        };
        const timer = setTimeout(() => { removeEventListener("message", onReply); reject(new Error("Timeout " + name)); }, longFrames ? 360_000 : 75_000);
        addEventListener("message", onReply);
        widget.contentWindow.postMessage({ type: "neotalk:export-" + name, requestId, ...payload }, widgetOrigin, transfer);
      });
      const pose = await call("fetch-pose", { phrase: "APRENDER" });
      const bytes = pose.buffer.byteLength;
      const downloaded = longFrames ? await (await fetch("/documentary.pose")).arrayBuffer() : pose.buffer;
      const loadStarted = performance.now();
      const loaded = await call("load", { buffer: downloaded, fps: pose.fps, frameCount: longFrames || pose.frameCount }, [downloaded]);
      const loadMs = Math.round(performance.now() - loadStarted);
      const detached = downloaded.byteLength;
      const readPixels = async () => {
        const { bitmap, ...meta } = await call("frame");
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let bright = 0, hash = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] > 108 && pixels[i + 1] > 60) bright++;
          hash = Math.imul(hash, 31) + pixels[i] + 3 * pixels[i + 1] + 7 * pixels[i + 2] | 0;
        }
        return { ...meta, width: canvas.width, height: canvas.height, bright, hash };
      };
      const parked = await readPixels();
      if (exact) {
        if (!capabilities.includes("video-export-exact-v1")) throw Error("Runtime não anunciou captura exata.");
        await call("enable-exact");
        let different = false, previous;
        for (let frame = 0; frame < loaded.frameCount; frame++) {
          const next = await call("exact-frame", { frame });
          try {
            if (next.frame !== frame || !next.bitmap?.width) throw Error("Quadro nativo incorreto: " + frame);
            if (frame === 0 || frame === loaded.frameCount - 1) {
              const canvas = document.createElement("canvas"); canvas.width = canvas.height = 512;
              const ctx = canvas.getContext("2d"); ctx.drawImage(next.bitmap, 0, 0);
              const data = ctx.getImageData(0, 0, 512, 512).data;
              let hash = 0;
              for (let j = 0; j < data.length; j += 4) hash = Math.imul(hash, 31) + data[j] + 3 * data[j + 1] + 7 * data[j + 2] | 0;
              if (frame === 0) previous = hash;
              else different = previous !== hash;
            }
          } finally { next.bitmap?.close(); }
        }
        if (!different) throw Error("O primeiro e o último quadros têm os mesmos pixels.");
        return { capabilities, bytes, words: pose.words, detached, loaded, parked, exactFrames: loaded.frameCount, loadMs };
      }
      const started = await call("play");
      const until = performance.now() + (finishLong ? longFrames / 24 * 1000 + 12000 : longFrames ? 2500 : 10000);
      let finished;
      do {
        await new Promise(r => setTimeout(r, 160));
        finished = await readPixels();
      } while (!finished.finished && performance.now() < until);
      return { capabilities, bytes, words: pose.words, detached, loaded, parked, started, finished, loadMs };
    }, { widgetOrigin, longFrames: Number(process.env.VIDEO_EXPORT_LONG_FRAMES) || 0,
      finishLong: process.env.VIDEO_EXPORT_ASSERT_LAST === "1", exact: process.env.VIDEO_EXPORT_EXACT === "1" });
    assert.ok(result.capabilities.includes("video-export-v1"));
    assert.equal(result.bytes, source.length);
    assert.equal(result.detached, 0);
    assert.deepEqual(result.words, ["APRENDER"]);
    const longFrames = Number(process.env.VIDEO_EXPORT_LONG_FRAMES) || 0;
    assert.equal(result.loaded.frameCount, longFrames || sourceFrames);
    if (result.exactFrames !== undefined) {
      assert.equal(result.exactFrames, longFrames || sourceFrames);
    } else {
    assert.equal(result.started.fps, 24);
    assert.equal(result.parked.width, 512);
    assert.equal(result.parked.height, 512);
    assert.ok(result.parked.bright > 1000, "First real frame should contain visible avatar pixels");
    if (!longFrames || process.env.VIDEO_EXPORT_ASSERT_LAST === "1") {
      assert.ok(result.finished.finished);
      assert.equal(result.finished.frame, (longFrames || sourceFrames) - 1);
    } else assert.ok(result.finished.frame > 10);
    assert.notEqual(result.parked.hash, result.finished.hash);
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify(result));
    await page.close();
    if (modules.size) {
      const composedPage = await browser.newPage();
      await composedPage.goto(parentOrigin);
      await composedPage.evaluate(({ widgetOrigin, longFrames }) => {
        const frame = document.querySelector("iframe");
        window.readyToCompose = false;
        addEventListener("message", ({ origin, source, data }) => {
          if (origin === widgetOrigin && source === frame.contentWindow && data?.capabilities?.includes("video-export-v1")) window.readyToCompose = true;
        });
        frame.src = widgetOrigin + "/widget?export=1&background=%2310233f";
        const video = document.createElement("video");
        video.src = "/source.mp4";
        document.body.append(video);
        document.querySelector("button").onclick = async () => {
          const audio = new AudioContext();
          await audio.resume();
          const timelineDebug = [];
          addEventListener("message", ({ data }) => {
            if (data?.type === "neotalk:playback-frame") timelineDebug.push([
              data.status, Math.round(performance.now()), data.frame, video.currentTime,
            ]);
          });
          try {
            const { composeVideo, ExportWidget } = await import("/videoComposition.js");
            const { createTimedPoseBuilder } = await import("/videoTimedPose.js");
            const { signal } = new AbortController();
            const widget = new ExportWidget(frame, widgetOrigin, signal);
            let timeline;
            if (longFrames) {
              const pose = await (await fetch("/documentary.pose")).arrayBuffer();
              if (Math.round(video.duration * 24) !== longFrames) throw Error("QA source duration differs from pose");
              timeline = { pose, fps: 24, frameCount: longFrames };
            } else {
              const part = await widget.request("fetch-pose", { phrase: "APRENDER" });
              const builder = createTimedPoseBuilder({ durationMs: video.duration * 1000 });
              for (const startMs of [100, 2000]) {
                builder.append({ startMs, endMs: startMs + 1300, pose: part.buffer, fps: part.fps }, signal);
              }
              timeline = builder.finish(signal);
            }
            const { pose, fps, frameCount } = timeline;
            await widget.request("load", { buffer: pose, fps, frameCount }, [pose]);
            const blob = await composeVideo({ video, canvas: document.createElement("canvas"), audio, widget, signal,
              fps, position: "top-left", onProgress() {} });
            const url = URL.createObjectURL(blob);
            const chunks = new Uint8Array(await blob.arrayBuffer());
            let binary = "";
            for (let i = 0; i < chunks.length; i += 8192) binary += String.fromCharCode(...chunks.subarray(i, i + 8192));
            window.composition = { mime: blob.type, size: chunks.length, base64: btoa(binary) };
            URL.revokeObjectURL(url);
          } catch (error) { window.composition = { error: error.message, timelineDebug }; }
          await audio.close();
        };
      }, { widgetOrigin, longFrames: Number(process.env.VIDEO_EXPORT_COMPOSE_LONG) || 0 });
      await composedPage.waitForFunction(() => window.readyToCompose && document.querySelector("video").readyState >= 2, undefined, { timeout: 120_000 });
      await composedPage.getByRole("button").click();
      await composedPage.waitForFunction(() => window.composition, undefined, { timeout: 90_000 });
      const output = await composedPage.evaluate(() => window.composition);
      if (output.error) console.error(JSON.stringify(output.timelineDebug));
      assert.equal(output.error, undefined);
      assert.ok(output.size > 10000);
      const file = process.env.VIDEO_EXPORT_TEST_OUTPUT || "video-export-smoke." + (output.mime.startsWith("video/mp4") ? "mp4" : "webm");
      writeFileSync(file, Buffer.from(output.base64, "base64"), { flag: "wx" });
      console.log(JSON.stringify({ composed: file, size: output.size, mime: output.mime }));
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => { widget.close(); parent.close(); });
