// Over a full cycle, every build runs equally often in each position and
// follows every other build equally often within a round.
export function planPairs(scenarios, labels, rounds) {
  const [a, b, c, d] = labels;
  const orders = {
    2: [[a, b], [b, a]],
    3: [[a, b, c], [c, b, a], [b, c, a], [a, c, b], [c, a, b], [b, a, c]],
    4: [[a, b, d, c], [b, c, a, d], [c, d, b, a], [d, a, c, b]],
  }[labels.length];
  return Array.from({ length: rounds }, (_, index) => scenarios.map(({ name }, scenarioIndex) => ({
    scenario: name,
    round: index + 1,
    arms: orders[(index + scenarioIndex) % orders.length].map((build) => ({ build, attempts: [] })),
  }))).flat();
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
}

export function summarize(pairs, labels, scenarios) {
  const arms = labels.map((build) => {
    const runs = pairs.flatMap((pair) => pair.arms.filter((arm) => arm.build === build));
    const first = runs.flatMap((arm) => arm.attempts.slice(0, 1));
    const attempts = runs.flatMap((arm) => arm.attempts);
    return {
      build,
      planned: runs.length,
      started: first.length,
      firstPasses: first.filter((attempt) => attempt.ok).length,
      passes: runs.filter((arm) => arm.attempts.some((attempt) => attempt.ok)).length,
      attempts: attempts.length,
      failedAttempts: attempts.filter((attempt) => !attempt.ok).length,
      retries: attempts.length - first.length,
    };
  });
  const [baseline, ...candidates] = labels;
  const comparisons = scenarios.flatMap(({ name, seeks }) => candidates.map((candidate) => {
    const trials = pairs.filter((pair) => pair.scenario === name);
    const both = [];
    for (const { arms } of trials) {
      const base = arms.find((arm) => arm.build === baseline).attempts[0];
      const other = arms.find((arm) => arm.build === candidate).attempts[0];
      if (base?.ok && other?.ok) both.push([base.observation, other.observation]);
    }
    const compare = (get) => {
      const differences = [];
      for (const [base, candidate] of both) {
        const a = get(base);
        const b = get(candidate);
        if (Number.isFinite(a) && Number.isFinite(b)) differences.push(b - a);
      }
      return { n: differences.length, medianDelta: median(differences) };
    };
    return {
      scenario: name,
      baseline,
      candidate,
      plannedPairs: trials.length,
      firstPassPairs: both.length,
      firstProcessedAudioMs: compare((run) => run.startup?.firstProcessedAudioMs),
      holdCount: compare((run) => run.holds?.length),
      holdDurationMs: compare((run) => run.holds?.reduce((total, hold) => total + hold.durationMs, 0)),
      seeks: seeks.map((target, index) => ({
        target,
        playbackResumeMs: compare((run) => run.seeks[index]?.playbackResumeMs),
        firstProcessedAudioMs: compare((run) => run.seeks[index]?.firstProcessedAudioMs),
      })),
    };
  }));
  return { arms, comparisons };
}
