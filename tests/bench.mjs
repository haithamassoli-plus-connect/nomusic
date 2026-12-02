// Local paired browser benchmark. See docs/testing.md for the scenario format.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { cpus, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { planPairs, summarize } from "./bench-summary.mjs";
import { chromePath, clickButton, debugRequest, FIREFOX, launch, newPage, sleep, until, WORK } from "./harness.mjs";
import { serve } from "./serve.mjs";

const HELP = `Usage: node bench.mjs --build baseline=/path/to/extension --build candidate=/path/to/extension [options]
  --build LABEL=DIR   Two to four extension directories. The first is the baseline.
  --media-dir DIR    Media directory (default: <work dir>/media)
  --manifest FILE    JSON array of local scenarios (default: synthetic VP9/Opus)
  --rounds N         Repetitions per scenario (default: 2)
  --retries N        Additional fresh attempts per failed arm (default: 0)
  --timeout-ms N     Timeout per playback phase (default: 30000)
  --headed           Run with a browser window
  --out FILE         JSON report path (default: <work dir>/results/bench-<time>.json)
`;
const DEFAULT_SCENARIOS = [{ name: "synthetic-seeks", media: "synth", variant: "webm-vp9", seeks: [12, 42, 8] }];
const LEAD_SECONDS = 1;
const BETWEEN_SECONDS = 1;

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function filesUnder(dir) {
  return readdirSync(dir).flatMap((name) =>
    statSync(join(dir, name)).isDirectory() ? filesUnder(join(dir, name)).map((file) => join(name, file)) : [name]);
}

function fingerprint(dir, files) {
  const rows = [...new Set(files)].sort().map((file) => [
    file.replaceAll("\\", "/"), createHash("sha256").update(readFileSync(join(dir, file))).digest("hex"),
  ]);
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

function readBuild(spec, hashes) {
  const separator = spec.indexOf("=");
  if (separator <= 0 || separator === spec.length - 1) throw new Error(`expected --build LABEL=DIR, got "${spec}"`);
  const build = spec.slice(0, separator);
  const path = realpathSync(spec.slice(separator + 1));
  const { version } = readJson(join(path, "manifest.json"));
  if (!hashes.has(path)) hashes.set(path, fingerprint(path, filesUnder(path)));
  return { build, path, version, sha256: hashes.get(path) };
}

function fixtureName(value) {
  return typeof value === "string" && /^[a-z\d_][a-z\d_.-]*$/i.test(value);
}

function readScenarios(path, mediaDir) {
  const entries = path ? readJson(path) : DEFAULT_SCENARIOS;
  if (!Array.isArray(entries) || !entries.length) throw new Error("scenario manifest must be a non-empty JSON array");
  const names = new Set();
  const hashes = new Map();
  return entries.map((entry) => {
    const { name, media, variant, seeks, playSeconds = 6, aheadSeconds = 30, playbackRate = 1 } = entry ?? {};
    if (!fixtureName(name) || !fixtureName(media) || !fixtureName(variant) || names.has(name)) {
      throw new Error("scenarios need distinct name, media and variant identifiers (letters, digits, underscores, dots and hyphens)");
    }
    names.add(name);
    if (!Array.isArray(seeks) || seeks.some((target) => !Number.isFinite(target) || target < 0) ||
        !Number.isFinite(playSeconds) || playSeconds < BETWEEN_SECONDS || !Number.isFinite(aheadSeconds) || aheadSeconds <= 0) {
      throw new Error(`${name}: expected a seeks array of nonnegative seconds, playSeconds >= 1 and aheadSeconds > 0`);
    }
    if (!Number.isFinite(playbackRate) || playbackRate < 0.25 || playbackRate > 2) {
      throw new Error(`${name}: playbackRate must be between 0.25 and 2`);
    }
    const dir = join(mediaDir, media, variant);
    const config = readJson(join(dir, "player.json"));
    if (config.mode !== "segments" || !config.tracks?.some((track) => track.mime.startsWith("audio/")) ||
        !Number.isFinite(config.duration)) {
      throw new Error(`${name}: expected a local player.json for segmented Media Source with an audio track`);
    }
    if (Math.max(LEAD_SECONDS + BETWEEN_SECONDS, ...seeks) + playSeconds + 1 >= config.duration) {
      throw new Error(`${name}: fixture duration (${config.duration}s) must leave time to play beyond all scripted positions`);
    }
    if (!hashes.has(dir)) {
      const files = config.tracks.flatMap((track) => [track.init, ...track.segments.map(({ url }) => url)]);
      hashes.set(dir, fingerprint(dir, ["player.json", ...files]));
    }
    return { name, media, variant, seeks, playSeconds, aheadSeconds, playbackRate, mediaSha256: hashes.get(dir) };
  });
}

function integer(value, name, minimum) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < minimum) {
    throw new Error(`--${name} must be an integer >= ${minimum}`);
  }
  return number;
}

async function runAttempt(build, scenario, origin, { headless, timeoutMs }, number) {
  const result = { number, ok: false, browserVersion: null, observation: null };
  let browser, page, stage = "launch";
  const read = async (args) => {
    const observation = await debugRequest(page, "benchmark", args);
    if (observation) result.observation = observation;
    return observation;
  };
  const checkFailure = (state) => {
    if (state?.status === "failed") throw new Error(`Musicless reported ${state.failure?.reason ?? "a failure"}`);
    if (state?.mediaError) throw new Error(`Media error ${state.mediaError.code}: ${state.mediaError.message}`);
    if (state?.ended) throw new Error("media ended");
  };
  const wait = async (ready) => {
    const deadline = performance.now() + timeoutMs;
    do {
      const state = await read();
      checkFailure(state);
      if (state?.status === "on" && ready(state)) return state;
      await sleep(100);
    } while (performance.now() < deadline);
    throw new Error(`timed out after ${timeoutMs} ms`);
  };
  try {
    ({ browser } = await launch({ extensionPath: build.path, autoStart: false, headless, benchmark: true }));
    result.browserVersion = await browser.version();
    stage = "player";
    page = await newPage(browser);
    const query = new URLSearchParams({ media: scenario.media, variant: scenario.variant, ahead: scenario.aheadSeconds });
    await page.goto(`${origin}/player.html?${query}`, { timeout: timeoutMs });
    await until(page, () => window.playerReady && document.querySelector("video").readyState >= 2, null,
      { timeout: timeoutMs, label: "local media to be ready" });
    const initial = await debugRequest(page, "state");
    if (initial?.status !== "off") throw new Error(`expected Musicless off before the click, got ${initial?.status ?? "no session"}`);
    await page.evaluate((rate) => {
      const video = document.querySelector("video");
      video.playbackRate = rate;
      video.play().catch(() => {});
    }, scenario.playbackRate);
    await until(page, (seconds) => {
      const video = document.querySelector("video");
      return !video.paused && video.currentTime >= seconds;
    }, LEAD_SECONDS, { timeout: timeoutMs, label: "original playback to advance" });

    stage = "startup";
    await clickButton(page, { timeout: timeoutMs });
    const started = await wait((state) => state.startup.firstProcessedAudioMs !== null);
    let position = started.startup.position;
    for (const [index, target] of scenario.seeks.entries()) {
      stage = `before-seek-${index + 1}`;
      await wait((state) => state.currentTime >= position + BETWEEN_SECONDS);
      stage = `seek-${index + 1}`;
      if (!await read({ seekTo: target })) throw new Error("no benchmark seek acknowledgement");
      const resumed = await wait((state) => {
        const seek = state.seeks[index];
        return seek?.playbackResumeMs != null && seek.firstProcessedAudioMs !== null;
      });
      position = resumed.seeks[index].landedAt;
    }
    stage = "play-through";
    await wait((state) => state.currentTime >= position + scenario.playSeconds);
    const details = await read({ details: true });
    if (!details?.holds) throw new Error("final benchmark diagnostics unavailable");
    checkFailure(details);
    result.ok = true;
  } catch (error) {
    result.error = { stage, message: error.message };
    if (page) await read({ details: true }).catch(() => {});
  } finally {
    if (page?.logs.length) result.logs = page.logs;
    try {
      await browser?.close();
    } catch (error) {
      result.ok = false;
      result.error ??= { stage: "browser-close", message: error.message };
      result.closeError = error.message;
      browser.process()?.kill("SIGKILL");
    }
  }
  return result;
}

async function main() {
  const { values } = parseArgs({ options: {
    build: { type: "string", multiple: true }, "media-dir": { type: "string" }, manifest: { type: "string" },
    rounds: { type: "string", default: "2" }, retries: { type: "string", default: "0" },
    "timeout-ms": { type: "string", default: "30000" }, headed: { type: "boolean" },
    out: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log(HELP.trimEnd());
    return;
  }
  if (![2, 3, 4].includes(values.build?.length)) throw new Error("pass two to four --build LABEL=DIR arguments (see --help)");
  const hashes = new Map();
  const builds = values.build.map((spec) => readBuild(spec, hashes));
  const labels = builds.map(({ build }) => build);
  if (new Set(labels).size !== labels.length) throw new Error("build labels must be distinct");
  const mediaDir = resolve(values["media-dir"] ?? join(WORK, "media"));
  const scenarios = readScenarios(values.manifest, mediaDir);
  const settings = {
    rounds: integer(values.rounds, "rounds", 1),
    retries: integer(values.retries, "retries", 0),
    timeoutMs: integer(values["timeout-ms"], "timeout-ms", 1),
    headless: !values.headed,
    mediaDir,
  };
  const startedAt = new Date().toISOString();
  const path = resolve(values.out ?? join(WORK, "results", `bench-${startedAt.replaceAll(":", "-")}.json`));
  const pairs = planPairs(scenarios, labels, settings.rounds);
  const report = {
    schemaVersion: 2, startedAt, finishedAt: null,
    host: { platform: process.platform, release: release(), architecture: process.arch, cpu: cpus()[0]?.model, node: process.version },
    browser: { executable: FIREFOX || chromePath() },
    settings, builds, scenarios, pairs,
  };
  mkdirSync(dirname(path), { recursive: true });
  const save = () => {
    report.summary = summarize(pairs, labels, scenarios);
    writeFileSync(`${path}.tmp`, JSON.stringify(report, null, 2) + "\n");
    renameSync(`${path}.tmp`, path);
  };
  save();
  console.log(`Report: ${path}`);
  const server = await serve(mediaDir, 0);
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    for (const pair of pairs) {
      const scenario = scenarios.find(({ name }) => name === pair.scenario);
      for (let number = 1; number <= settings.retries + 1; number++) {
        for (const arm of pair.arms) {
          if (arm.attempts.at(-1)?.ok) continue;
          const build = builds.find((entry) => entry.build === arm.build);
          const attempt = await runAttempt(build, scenario, origin, settings, number);
          arm.attempts.push(attempt);
          save();
          const outcome = attempt.ok ? `PASS (${Math.round(attempt.observation.startup.firstProcessedAudioMs)} ms to processed audio)` :
            `FAIL (${attempt.error.stage}: ${attempt.error.message})`;
          console.log(`Round ${pair.round} ${pair.scenario} / ${arm.build} / attempt ${number}: ${outcome}`);
        }
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  report.finishedAt = new Date().toISOString();
  save();
  for (const arm of report.summary.arms) {
    console.log(`${arm.build}: ${arm.firstPasses}/${arm.planned} first attempts passed, ${arm.passes}/${arm.planned} after retries (${arm.failedAttempts}/${arm.attempts} failed attempts)`);
  }
  if (report.summary.arms.some((arm) => arm.passes < arm.planned)) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
