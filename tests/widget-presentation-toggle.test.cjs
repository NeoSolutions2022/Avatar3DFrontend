const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

const js = readFileSync(join(__dirname, "../frontend/widget.js"), "utf8");
const capable = { presentationToggleVersion: 1 };
const legacy = { presentationFreedom: { min: 0, max: 1 } };
function harness(avatar = "elia") {
  const calls = [], statuses = [];
  const state = { avatar, unity: { SendMessage(...args) { calls.push(args); } }, runtimeObject: "ELIA" };
  const context = vm.createContext({ state, emitStatus: (...args) => statuses.push(args) });
  vm.runInContext(js.slice(js.indexOf("function sendUnity"), js.indexOf("function runtimeAssetUrl")), context);
  vm.runInContext(js.slice(js.indexOf("async function unloadRuntime"), js.indexOf("async function initializeAvatar")), context);
  return { state, calls, statuses, apply: context.applyEliaPresentationEnabled, unload: context.unloadRuntime };
}

test("false and true cross the bridge as strings; the configured value survives reload", async () => {
  const h = harness();
  h.state.effectiveEliaPlaybackSpeed = 1.5;
  h.state.effectiveEliaPresentationFreedom = 1;
  h.state.eliaPresentationEnabled = false;
  assert.equal(h.apply(capable), true);
  assert.equal(h.state.appliedEliaPresentationEnabled, false);
  assert.equal(h.state.effectiveEliaPlaybackSpeed, null);
  assert.equal(h.state.effectiveEliaPresentationFreedom, null);
  const unity = h.state.unity;
  await h.unload();
  assert.equal(h.state.appliedEliaPresentationEnabled, null);
  assert.equal(h.state.eliaPresentationEnabled, false);
  h.state.unity = unity;
  h.state.eliaPresentationEnabled = true;
  assert.equal(h.apply(capable), true);
  assert.deepEqual(h.calls, [
    ["ELIA", "SetEliaLectureEnabledFromWidget", "false"],
    ["ELIA", "SetEliaLectureEnabledFromWidget", "true"],
  ]);
});

test("only a capable ELIA receives an explicit toggle", () => {
  const h = harness();
  for (const value of [undefined, null, "", "false", 0]) {
    h.state.eliaPresentationEnabled = value;
    assert.equal(h.apply(capable), false);
  }
  h.state.eliaPresentationEnabled = false;
  assert.equal(h.apply(legacy), false);
  assert.deepEqual(h.statuses.map(x => x[0]), ["presentation_toggle_unsupported"]);
  for (const avatar of ["lia", "asuna"]) {
    h.state.avatar = avatar;
    assert.equal(h.apply(capable), false);
  }
  assert.deepEqual(h.calls, []);
});

test("toggle is applied after instance selection and before any pose", () => {
  const init = js.slice(js.indexOf("async function initializeAvatar"), js.indexOf("async function loadPose"));
  assert.ok(init.indexOf("applyEliaPresentationEnabled(manifest)") > init.indexOf("state.unity = instance"));
  assert.ok(init.indexOf("applyEliaPresentationEnabled(manifest)") < init.indexOf("{ preview: true }"));
});
