// Safari's manifest (tools/safari-manifest.mjs) from the extension's own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { safariManifest } from "../../tools/safari-manifest.mjs";

const chrome = JSON.parse(readFileSync(new URL("../../extension/manifest.json", import.meta.url), "utf8"));
const backgroundSource = readFileSync(new URL("../../extension/background.js", import.meta.url), "utf8");

test("Safari's manifest is Chrome's with a non-persistent classic event page, safari-silence.js, and no minimum_chrome_version", () => {
  const safari = safariManifest(chrome);
  const { background, content_scripts: safariScripts, ...rest } = safari;
  const { background: chromeBackground, content_scripts: chromeScripts, minimum_chrome_version: _, ...shared } = chrome;
  assert.deepEqual(rest, shared, "everything else as it is");
  assert.deepEqual(background, { scripts: [chromeBackground.service_worker], persistent: false });
  assert.equal("minimum_chrome_version" in safari, false);
  assert.equal("type" in background, false);

  const chromeMain = chromeScripts.find((entry) => entry.world === "MAIN");
  const safariMain = safariScripts.find((entry) => entry.world === "MAIN");
  assert.equal(chromeMain.js.includes("safari-silence.js"), false, "Chrome/Firefox do not load safari-silence.js");
  assert.deepEqual(safariMain.js, [...chromeMain.js, "safari-silence.js"]);
  assert.deepEqual(
    safariScripts.filter((entry) => entry.world !== "MAIN"),
    chromeScripts.filter((entry) => entry.world !== "MAIN"),
  );
});

test("background.js stays classic-script compatible (no ES module import/export) for Safari", () => {
  assert.equal(/^\s*(?:import|export)\b/m.test(backgroundSource), false);
});
