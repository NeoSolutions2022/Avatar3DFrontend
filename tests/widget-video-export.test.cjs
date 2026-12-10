const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../frontend/widget.js"), "utf8");
const origin = "https://plataforma.neotalk.app";
function harness(mode = true, extra = {}) {
  const replies = [], calls = [], parent = { postMessage: (...args) => replies.push(args) };
  const state = {
    allowedOrigins: ["*"], videoExportOrigins: [origin], videoExportCapable: true,
    videoExportBusy: false, poseCache: new Map(), poseFiles: new Map(), poseFileBytes: 0,
  };
  const window = { parent, location: { origin: "https://widget.test" }, setTimeout };
  const ctx = vm.createContext({
    videoExportMode: mode, window, initialControllerWindow: parent, state, URL, Blob, AbortSignal,
    ArrayBuffer, TextDecoder, clearTimeout, maxExportClipBytes: 256, maxExportPoseBytes: 256,
    maxExportPoseFrames: 18000, elements: { canvas: { width: 512, height: 512 } },
    sendUnity(...args) { calls.push(args); },
    resolvePoseUrl(value) {
      const url = new URL(value, window.location.origin);
      if (url.origin !== window.location.origin) throw new Error("origem inválida");
      return url.href;
    },
    normalizeOrigin(value) { try { return new URL(value).origin; } catch { return null; } },
    originAllowed: () => true,
    phraseKey: phrase => phrase.toLowerCase(),
    fetchSignPose: async () => ({ pose: { fps: 24, frame_count: 90, content_url: "/api/v1/poses/id-1/content" }, words: ["OLÁ"] }),
    fetch: async () => new Response(Uint8Array.from([1, 2, 3])),
    ...extra,
  });
  vm.runInContext(source.slice(source.indexOf("function videoExportControllerAllowed("), source.indexOf('window.addEventListener("message"')), ctx);
  const send = (type, fields = {}, meta = {}) => ctx.handleVideoExportRequest({
    origin, source: parent, data: { type: `neotalk:export-${type}`, requestId: "job-1", ...fields }, ...meta,
  });
  return { ctx, state, replies, calls, send };
}

test("export requests enforce opt-in, strict origin and exact parent", async () => {
  const closed = harness(false);
  await closed.send("fetch-pose", { phrase: "OLÁ" });
  assert.equal(closed.replies.length, 0);
  const h = harness();
  await h.send("fetch-pose", { phrase: "OLÁ" }, { origin: "https://elsewhere.test" });
  await h.send("fetch-pose", { phrase: "OLÁ" }, { origin: "null" });
  await h.send("fetch-pose", { phrase: "OLÁ" }, { source: { postMessage: () => assert.fail() } });
  await h.send("fetch-pose", { phrase: "OLÁ", requestId: "any/slash" });
  assert.equal(h.replies.length, 0);
  await h.send("fetch-pose", { phrase: " OLÁ\n " });
  const [[reply, target, transfer]] = h.replies;
  assert.equal(reply.type, "neotalk:export-result");
  assert.equal(reply.fps, 24);
  assert.equal(reply.frameCount, 90);
  assert.deepEqual(reply.words, ["OLÁ"]);
  assert.equal(target, origin);
  assert.equal(transfer[0], reply.buffer);
  assert.deepEqual([...new Uint8Array(reply.buffer)], [1, 2, 3]);
});

test("only bounded same-origin pose content is downloadable", async () => {
  const remote = harness(true, {
    fetchSignPose: async () => ({ pose: { content_url: "https://other.test/api/v1/poses/id/content" } }),
  });
  await remote.send("fetch-pose", { phrase: "OLÁ" });
  assert.match(remote.replies[0][0].error, /origem inválida/);
  // Use a cached result that references the wrong path, even though the origin is correct.
  remote.state.poseCache.set("olá", { pose: { content_url: "/api/v1/widget/config" } });
  await remote.send("fetch-pose", { phrase: "OLÁ" });
  assert.match(remote.replies[1][0].error, /URL de pose inválida/);
  let cancelled = false;
  const streaming = harness(true, {
    fetch: async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(200)); },
      cancel() { cancelled = true; },
    })),
  });
  await streaming.send("fetch-pose", { phrase: "OLÁ" });
  assert.match(streaming.replies[0][0].error, /limite/);
  assert.equal(cancelled, true);
});

test("load waits for real native draw, then pauses; frame transfer is single-flight", async () => {
  let h, readUrl, drawBitmap;
  h = harness(true, {
    async loadPose(pose, options) {
      readUrl = h.state.poseFiles.get(pose.content_url).url;
      h.state.playbackContext = { loadId: "pose-1", videoExportId: options.videoExportId };
    },
    createImageBitmap: async () => new Promise(resolve => { drawBitmap = resolve; }),
  });
  const bytes = new TextEncoder().encode("# Frame: first - Body Keypoints\n");
  const loading = h.send("load", { buffer: bytes.buffer, fps: 24, frameCount: 3 });
  const playback = h.state.videoExportPlayback;
  const context = h.state.playbackContext;
  assert.equal(playback.ready, false);
  assert.equal(h.replies.length, 0);
  const poseResponse = await fetch(readUrl);
  assert.equal(await poseResponse.text(), new TextDecoder().decode(bytes));
  h.ctx.observeVideoExportFrame(context, { status: "preparing", frame: 0, frameCount: 3, fps: 24 });
  assert.equal(playback.ready, false);
  h.ctx.observeVideoExportFrame(context, { status: "started", frame: 0, frameCount: 3, fps: 24 });
  await loading;
  assert.equal(playback.ready, true);
  assert.deepEqual(h.calls[0], ["PausePlayback"]);
  assert.equal(h.state.poseFiles.size, 0);

  const playing = h.send("play", { requestId: "play" });
  assert.equal(h.replies.length, 1);
  assert.deepEqual(h.calls.slice(1), [["SetPlaybackId", "pose-1"], ["PlayFromStart"]]);
  h.ctx.observeVideoExportFrame(context, { status: "started", frame: 0, frameCount: 3, fps: 24 });
  await playing;
  h.ctx.observeVideoExportFrame(context, { status: "finished", frame: 2, frameCount: 3, fps: 24 });
  const capturing = h.send("frame", { requestId: "frame-1" });
  await h.send("frame", { requestId: "frame-2" });
  assert.match(h.replies.at(-1)[0].error, /andamento/);
  const bitmap = { close() { assert.fail(); } };
  drawBitmap(bitmap);
  await capturing;
  const [result, frameOrigin, transferable] = h.replies.at(-1);
  assert.equal(result.finished, true);
  assert.equal(result.frame, 2);
  assert.equal(result.bitmap, bitmap);
  assert.equal(transferable[0], bitmap);
  assert.equal(frameOrigin, origin);
});
