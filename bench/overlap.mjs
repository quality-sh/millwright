// Playwright test intervals include fixture work and waits. They are not CPU time.
export function measureOverlap(intervals) {
  const changes = new Map();
  for (const [start, end] of intervals) {
    if (end <= start) continue;
    changes.set(start, (changes.get(start) ?? 0) + 1);
    changes.set(end, (changes.get(end) ?? 0) - 1);
  }
  const times = [...changes.keys()].sort((a, b) => a - b);
  const spanMs = times.length ? times.at(-1) - times[0] : 0;
  const histogram = [0];
  let active = 0, total = 0;
  for (let i = 0; i + 1 < times.length; i++) {
    active += changes.get(times[i]);
    const ms = times[i + 1] - times[i];
    histogram[active] = (histogram[active] ?? 0) + ms;
    total += active * ms;
  }
  let cumulative = 0;
  const medianActive = histogram.findIndex(ms => {
    cumulative += ms ?? 0;
    return cumulative >= spanMs / 2;
  });
  return {
    peakActive: histogram.length - 1,
    meanActive: spanMs ? Number((total / spanMs).toFixed(2)) : 0,
    medianActive, peakMs: histogram.at(-1), spanMs,
  };
}
