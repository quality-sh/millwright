// Playwright's timeout accounting can count time before page.pause() twice.
// Use worker-reported hook boundaries for elapsed time, including fixture work.
export function measureWorkerTiming(tests, attempts, workers) {
  if (!Array.isArray(tests) || tests.length !== attempts.size || !tests.length)
    throw Error('missing worker timings');
  const seen = new Set();
  const workerEnds = new Map();
  const slotEnds = new Map();
  const intervals = [];
  const durationsMs = [];
  for (const test of tests.toSorted((a, b) => a.start - b.start || a.end - b.end)) {
    const { id, start, end, workerIndex, parallelIndex, retry, status } = test;
    const result = attempts.get(id);
    if (!result || seen.has(id) || retry !== 0 || result.retry !== retry || status !== result.status ||
        !Number.isInteger(workerIndex) || workerIndex < 0 || result.workerIndex !== workerIndex ||
        !Number.isInteger(parallelIndex) || parallelIndex < 0 || parallelIndex >= workers || result.parallelIndex !== parallelIndex)
      throw Error(`unmatched worker timing: ${id}`);
    seen.add(id);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
      throw Error(`invalid hook interval: ${id}`);
    if (start < workerEnds.get(workerIndex) || start < slotEnds.get(parallelIndex))
      throw Error(`overlapping worker intervals: ${id}`);
    workerEnds.set(workerIndex, end);
    slotEnds.set(parallelIndex, end);
    intervals.push([start, end]);
    if (status === 'passed') durationsMs.push(end - start);
  }
  const overlap = measureOverlap(intervals);
  if (!overlap.spanMs || overlap.peakActive > workers) throw Error('invalid worker overlap');
  return { ...overlap, durationsMs };
}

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
