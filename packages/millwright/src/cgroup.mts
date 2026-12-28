import fs from 'node:fs';
import os from 'node:os';

function readText(path: string) {
  try {
    return fs.readFileSync(path, 'utf8').trim();
  } catch {
    return null;
  }
}

// @provenance rule: rule_mw_cpu_roots
// @provenance rule: rule_mw_packed_budget
export function detectResourceBudget() {
  const hostCpus = os.cpus().length || 1;
  const hostMemBytes = os.totalmem();

  let cgroupCpus = null;
  const cpuMax = readText('/sys/fs/cgroup/cpu.max');
  if (cpuMax) {
    const [quotaStr, periodStr] = cpuMax.split(/\s+/);
    if (quotaStr && quotaStr !== 'max' && periodStr) {
      const quota = Number(quotaStr);
      const period = Number(periodStr);
      if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0)
        cgroupCpus = quota / period;
    }
  }

  let cgroupMemBytes = null;
  const memMax = readText('/sys/fs/cgroup/memory.max');
  if (memMax && memMax !== 'max') {
    const parsed = Number(memMax);
    if (Number.isFinite(parsed) && parsed > 0)
      cgroupMemBytes = parsed;
  }

  // Also check Linux CPU affinity mask (e.g. taskset -c 0,1)
  let affinityCpus = null;
  const procStatus = readText('/proc/self/status');
  if (procStatus) {
    const match = procStatus.match(/^Cpus_allowed_list:\s*(.+)$/m);
    if (match) {
      let count = 0;
      for (const part of match[1].split(',')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        if (trimmed.includes('-')) {
          const [a, b] = trimmed.split('-').map(Number);
          if (Number.isFinite(a) && Number.isFinite(b) && b >= a)
            count += (b - a + 1);
        } else {
          count += 1;
        }
      }
      if (count > 0)
        affinityCpus = count;
    }
  }

  const effectiveCpus = Math.max(
    1,
    Math.min(
      hostCpus,
      cgroupCpus ?? hostCpus,
      affinityCpus ?? hostCpus,
    ),
  );
  const effectiveMemBytes = Math.min(hostMemBytes, cgroupMemBytes ?? hostMemBytes);
  const effectiveMemGiB = effectiveMemBytes / (1024 ** 3);

  // Runner profile recommendations calibrated from local 2-vCPU pilots (docs/research/github-runner-optimizations.md)
  // - 2 vCPU / 8 GiB class: share one Chromium root, up to 16 virtual slots
  // - 4+ vCPU / 16+ GiB class: 2-4 pooled Chromium roots, up to 32 virtual slots
  const recommendedRoots = effectiveCpus <= 2 ? 1 : Math.min(4, Math.max(2, Math.floor(effectiveCpus / 2)));
  const recommendedVirtualWorkers = Math.max(
    2,
    Math.min(
      32,
      Math.floor(effectiveCpus * 8),
      Math.max(2, Math.floor((effectiveMemGiB * 0.65 - recommendedRoots * 0.25) / 0.08)),
    ),
  );

  return {
    hostCpus,
    cgroupCpus,
    affinityCpus,
    effectiveCpus,
    hostMemGiB: Number((hostMemBytes / (1024 ** 3)).toFixed(2)),
    cgroupMemGiB: cgroupMemBytes ? Number((cgroupMemBytes / (1024 ** 3)).toFixed(2)) : null,
    effectiveMemGiB: Number(effectiveMemGiB.toFixed(2)),
    recommendedRoots,
    packedRendererLimit: effectiveCpus >= 4 ? 8 : 4,
    recommendedVirtualWorkers,
  };
}
