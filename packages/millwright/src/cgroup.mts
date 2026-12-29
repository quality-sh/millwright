import fs from 'node:fs';
import os from 'node:os';

function readText(path: string) {
  try {
    return fs.readFileSync(path, 'utf8').trim();
  } catch {
    return null;
  }
}

function positiveNumber(raw: string | null) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function cpuQuota() {
  const limits = readText('/sys/fs/cgroup/cpu.max');
  if (!limits) {
    return null;
  }
  const [quota, period] = limits.split(/\s+/).map(positiveNumber);
  return quota && period ? quota / period : null;
}
function cpuAffinity() {
  const allowed = readText('/proc/self/status')?.match(/^Cpus_allowed_list:\s*(.+)$/m);
  if (!allowed) {
    return null;
  }
  let count = 0;
  for (const part of allowed[1].split(',')) {
    if (!part.trim()) {
      continue;
    }
    const [first, last = first] = part.split('-').map(Number);
    if (Number.isFinite(first) && Number.isFinite(last) && last >= first) {
      count += last - first + 1;
    }
  }
  return count || null;
}
// @provenance rule: rule_mw_cpu_roots
// @provenance rule: rule_mw_packed_budget
export function detectResourceBudget() {
  const hostCpus = os.cpus().length || 1;
  const hostMemBytes = os.totalmem();

  const cgroupCpus = cpuQuota();
  const cgroupMemBytes = positiveNumber(readText('/sys/fs/cgroup/memory.max'));
  const affinityCpus = cpuAffinity();

  const effectiveCpus = Math.max(1, Math.min(hostCpus, cgroupCpus ?? hostCpus, affinityCpus ?? hostCpus));
  const effectiveMemBytes = Math.min(hostMemBytes, cgroupMemBytes ?? hostMemBytes);
  const effectiveMemGiB = effectiveMemBytes / 1024 ** 3;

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
    hostMemGiB: Number((hostMemBytes / 1024 ** 3).toFixed(2)),
    cgroupMemGiB: cgroupMemBytes ? Number((cgroupMemBytes / 1024 ** 3).toFixed(2)) : null,
    effectiveMemGiB: Number(effectiveMemGiB.toFixed(2)),
    recommendedRoots,
    packedRendererLimit: effectiveCpus >= 4 ? 8 : 4,
    recommendedVirtualWorkers,
  };
}
