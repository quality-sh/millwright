import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function matrix(env) {
  const workers = JSON.parse(env.WORKERS_JSON);
  const rep = Array.from({ length: Number(env.REPLICATIONS) }, (_, i) => i + 1);
  const names = new Set();
  const candidate = JSON.parse(env.CANDIDATES_JSON).map(input => {
    const c = typeof input === 'string' ? { name: input, variant: input } : input;
    if (typeof c.name !== 'string' || !/^[\w.-]+$/.test(c.name) || names.has(c.name))
      throw Error('Expected distinct candidate names (letters, digits, _, . or -)');
    names.add(c.name);
    if (Object.keys(c).some(k => !['name', 'ref', 'variant', 'env', 'flags', 'assetCache'].includes(k)) ||
        (c.ref !== undefined && (typeof c.ref !== 'string' || !/^[\w][\w./-]*$/.test(c.ref))) ||
        (c.flags !== undefined && (!Array.isArray(c.flags) || !c.flags.every(f => typeof f === 'string' && f.startsWith('--')))) ||
        (c.assetCache !== undefined && typeof c.assetCache !== 'boolean') ||
        (c.env !== undefined && (!c.env || typeof c.env !== 'object' || Array.isArray(c.env) ||
          Object.entries(c.env).some(([k, v]) => !/^[A-Za-z_]\w*$/.test(k) || typeof v !== 'string'))))
      throw Error(`Invalid candidate ${c.name}`);
    return c;
  });
  if (!Array.isArray(workers) || !workers.length || new Set(workers).size !== workers.length ||
      workers.some(w => !Number.isInteger(w) || w < 1 || w > 256) || !candidate.length ||
      ![1, 2, 3, 5].includes(rep.length) || workers.length * candidate.length * rep.length > 256)
    throw Error('Invalid worker counts, replications or matrix size');
  return { candidate, workers, rep };
}

const metrics = {
  wallSec: r => r.wallSec,
  workloadCpuSec: r => r.diagnostics.workloadCpuSec,
  sampledPeakCgroupMiB: r => r.sampledPeakCgroupMiB,
  'roles.node': r => r.diagnostics.sampledCpuSec.node,
  'roles.renderer': r => r.diagnostics.sampledCpuSec.renderer,
  p50Ms: r => r.p50Ms,
  p95Ms: r => r.p95Ms,
};

function delta(rows, metric) {
  const order = ['control-1', 'treatment-1', 'treatment-2', 'control-2'];
  if (rows.length !== 4 || !rows.every((r, i) => r.strictPass && r.arm === order[i])) return null;
  const values = rows.map(metric);
  if (!values.every(Number.isFinite) || values.some(v => v < 0)) return null;
  const [a, b, c, d] = values;
  return a + d > 0 ? 100 * ((b + c) / (a + d) - 1) : null;
}

function quantile(sorted, p) {
  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  return sorted[lower] + (index - lower) * (sorted[Math.ceil(index)] - sorted[lower]);
}

// At most five VMs per cell: enumerate all n^n bootstrap samples, no random seed.
function interval(values) {
  if (values.length < 2) return '—';
  if (values.length > 5) throw Error('Duplicate replications');
  const medians = [];
  function sample(prefix) {
    if (prefix.length === values.length) {
      medians.push(quantile(prefix.sort((a, b) => a - b), 0.5));
      return;
    }
    for (const v of values) sample([...prefix, v]);
  }
  sample([]);
  medians.sort((a, b) => a - b);
  // Invert the discrete bootstrap CDF rather than interpolating between outcomes.
  const bound = p => percent(medians[Math.ceil(p * medians.length) - 1]);
  return `${bound(0.025)} … ${bound(0.975)}`;
}

const percent = v => `${v.toFixed(2)}%`;
const range = (values, lo, hi) => `${percent(quantile(values, lo))} … ${percent(quantile(values, hi))}`;

export function summarize(cells, plan) {
  const groups = new Map();
  if (plan) for (const c of plan.candidate) for (const w of plan.workers) groups.set(`${c.name} | ${w}`, []);
  for (const { meta, rows } of cells) {
    const key = `${meta.candidate.name} | ${meta.workersList[0]}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(rows);
  }
  const lines = ['## Paired ABBA screening',
    'Δ = treatment mean / control mean − 1 per VM. Negative is faster. Failed or incomplete pairs excluded.',
    'Percentile bootstrap of the median across VMs; small samples are exploratory. No CI for one VM.',
    '', '| Candidate | W | Metric | Valid VMs | Median Δ | IQR (Q1 … Q3) | 95% CI |', '|---|---:|---|---:|---:|---:|---:|'];
  for (const [key, runs] of groups) {
    for (const [name, metric] of Object.entries(metrics)) {
      const values = runs.map(rows => delta(rows, metric)).filter(Number.isFinite).sort((a, b) => a - b);
      const stats = values.length
        ? `${percent(quantile(values, 0.5))} | ${range(values, 0.25, 0.75)} | ${interval(values)}` : '— | — | —';
      lines.push(`| ${key} | ${name} | ${values.length}/${plan?.rep.length ?? runs.length} | ${stats} |`);
    }
  }
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const plan = matrix(process.env);
  if (process.argv[2] === 'prep') {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify(plan)}\n`);
    for (const ref of new Set([process.env.CONTROL_REF, ...plan.candidate.map(c => c.ref).filter(Boolean)])) {
      if (!/^[\w][\w./-]*$/.test(ref)) throw Error('Invalid control ref');
      console.log(ref);
    }
  } else {
    const files = fs.globSync('exp-*/results.json', { cwd: process.argv[2] });
    console.log(summarize(files.map(file => JSON.parse(fs.readFileSync(path.join(process.argv[2], file)))), plan));
    if (files.length !== plan.workers.length * plan.rep.length * plan.candidate.length) process.exitCode = 1;
  }
}
