import { test } from "node:test";
import assert from "node:assert/strict";
import { planPairs, summarize } from "../bench-summary.mjs";

test("each scenario pairs all builds and rotates run order", () => {
  const scenarios = [{ name: "first" }, { name: "second" }];
  const labels = ["a", "b"];
  const pairs = planPairs(scenarios, labels, 2);
  assert.deepEqual(pairs.map(({ round, scenario, arms }) => [round, scenario, arms.map(({ build }) => build).join("")]), [
    [1, "first", "ab"], [1, "second", "ba"], [2, "first", "ba"], [2, "second", "ab"],
  ]);

  const three = planPairs(scenarios.slice(0, 1), ["a", "b", "c"], 6)
    .map(({ arms }) => arms.map(({ build }) => build).join(""));
  assert.deepEqual(three.slice(0, 2), ["abc", "cba"]);
  assert.deepEqual(three.toSorted(), ["abc", "acb", "bac", "bca", "cab", "cba"]);
});

test("four builds balance position and previous build within four rounds", () => {
  const labels = ["a", "b", "c", "d"];
  const orders = planPairs([{ name: "fixture" }], labels, 4)
    .map(({ arms }) => arms.map(({ build }) => build));
  for (const index of labels.keys()) {
    assert.deepEqual(orders.map((order) => order[index]).toSorted(), labels);
  }
  const neighbors = orders.flatMap((order) => order.slice(1).map((build, index) => order[index] + build));
  assert.equal(new Set(neighbors).size, 12);
});

test("failed and unstarted arms stay in denominators, and retries cannot enter first-attempt deltas", () => {
  const scenarios = [{ name: "synthetic", seeks: [9] }];
  const labels = ["a", "b"];
  const pairs = planPairs(scenarios, labels, 4);
  const success = (startupMs, resumeMs, outputMs) => ({
    ok: true,
    observation: {
      startup: { firstProcessedAudioMs: startupMs }, holds: [],
      seeks: [{ playbackResumeMs: resumeMs, firstProcessedAudioMs: outputMs }],
    },
  });
  pairs[0].arms[0].attempts.push(success(200, 100, 70));
  pairs[0].arms[1].attempts.push(success(180, 130, 110));
  pairs[1].arms[0].attempts.push({ ok: false }, success(900, 900, 900));
  pairs[1].arms[1].attempts.push(success(200, 100, 40));
  pairs[2].arms[0].attempts.push(success(200, 90, 100));
  pairs[2].arms[1].attempts.push(success(260, 110, null));

  const { arms, comparisons: [comparison] } = summarize(pairs, labels, scenarios);
  assert.deepEqual(arms, [
    { build: "a", planned: 4, started: 3, firstPasses: 3, passes: 3, attempts: 3, failedAttempts: 0, retries: 0 },
    { build: "b", planned: 4, started: 3, firstPasses: 2, passes: 3, attempts: 4, failedAttempts: 1, retries: 1 },
  ]);
  assert.equal(comparison.plannedPairs, 4);
  assert.equal(comparison.firstPassPairs, 2);
  assert.deepEqual(comparison.firstProcessedAudioMs, { n: 2, medianDelta: 20 });
  assert.deepEqual(comparison.holdDurationMs, { n: 2, medianDelta: 0 });
  assert.deepEqual(comparison.seeks, [{
    target: 9,
    playbackResumeMs: { n: 2, medianDelta: 25 },
    firstProcessedAudioMs: { n: 1, medianDelta: 40 },
  }]);
});
