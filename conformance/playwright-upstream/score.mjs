import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import manifest from './manifest.json' with { type: 'json' };
import baseline from './baseline.json' with { type: 'json' };

export function decode(events, side, incomplete = 'crashed') {
  const suites = events.filter(([type]) => type === 'suite');
  assert.equal(suites.length, 1, `${side}: invalid collection`);
  const ids = suites[0][1];
  assert(ids.length && new Set(ids).size === ids.length, `${side}: empty or duplicate ids`);
  const cases = Object.fromEntries(ids.map(id => [id, 'notRun']));
  let active;
  let launches = [];
  for (const [type,id,status] of events) {
    if (type === 'start') {
      assert(!active && Object.hasOwn(cases,id));
      assert.equal(cases[id],'notRun',`duplicate attempt: ${id}`);
      active = id;
      launches = [];
      cases[id] = incomplete;
    }
    if (type === 'launch') {
      assert(active, 'unattributed CLI launch');
      launches.push(id);
    }
    if (type === 'end') {
      assert.equal(id,active);
      const exercised = launches.length && launches.every(role => role === side);
      cases[id] = status === 'passed' && !exercised ? 'unexercised' :
        status === 'interrupted' ? incomplete : status;
      active = undefined;
    }
  }
  return cases;
}

export function summarize(oracle, candidate) {
  const ids = [...new Set([...Object.keys(oracle), ...Object.keys(candidate)])];
  const count = status => [oracle,candidate].map(map => ids.filter(id => (map[id] ?? 'crashed') === status).length);
  const [o,c] = count('passed');
  const shared = ids.filter(id => oracle[id] === 'passed' && candidate[id] === 'passed').length;
  return {
    total:ids.length, oracle:o, candidate:c, shared, only:c-shared, missing:o-shared,
    errors:count('failed'), timeouts:count('timedOut'), crashes:count('crashed'),
    notRun:count('notRun'), skipped:count('skipped'), unexercised:count('unexercised')
  };
}

export function coreCase(file,title) {
  return !/^(?:reporter-html|reporter-blob|watch|pause-at-end|babel|decorators|playwright\.ct-.*)$/.test(file)
    && !(file.startsWith('reporter') && title.startsWith('merged › '));
}

function category(file) {
  const groups = [
    [/snapshot|golden|screenshot/, 'Snapshots'],
    [/^expect/, 'Expect'],
    [/^reporter|stdio/, 'Reporters and stdio'],
    [/fixture|test-extend|test-use/, 'Fixtures'],
    [/hooks|global-setup|web-server/, 'Hooks and setup'],
    [/timeout|pause-at-end/, 'Timeouts and teardown'],
    [/loader|esm|resolver|babel|decorators/, 'TS, ESM and CJS'],
    [/shard|parallel|worker-index/, 'Sharding and workers'],
    [/retry|serial|repeat-each|max-failures/, 'Retries and serial'],
    [/config|deps|test-output-dir/, 'Config and projects'],
    [/^playwright/, 'Browser integration'],
    [/grep|filter|list|ignore|only-changed|cache|watch|exit-code|test-tag/, 'CLI and discovery'],
    [/test-info|test-step|test-modifiers/, 'Test API']
  ];
  return groups.find(([pattern]) => pattern.test(file))?.[1] ?? 'Core execution';
}

function cluster(file,status,error='',output='') {
  if (status !== 'failed') return `Execution: ${status}`;
  if (/Error: No tests found/.test(output)) return 'Test discovery: no tests found';
  if (/ERR_PARSE_ARGS|Unknown option/.test(output)) return 'CLI argument rejection';
  if (/ERR_MODULE_NOT_FOUND|Cannot find module|ERR_UNKNOWN_FILE_EXTENSION|Cannot use import statement/.test(output))
    return 'Module resolution or transform';
  if (/ENOENT.*report\.json|Cannot read properties of undefined.*'(suites|stats|config|results|errors)'/.test(error))
    return 'JSON reporter contract';
  if (/Expected: [1-9]\d*\s+Received: 0\b/.test(error) && !/\d+ (passed|failed|skipped)\b/.test(output))
    return 'Missing CLI summary or zero count';
  if (/is not a function/.test(output)) return 'Unavailable API or callable';
  return category(file);
}

function report(dir,link) {
  const read = name => readFileSync(resolve(dir,name),'utf8').trim();
  const inventories = readdirSync(dir).filter(f => /^inventory-\d+\.json$/.test(f)).map(f => JSON.parse(read(f)));
  assert(inventories.length);
  const {files,shards} = inventories[0];
  assert.equal(inventories.length,shards);
  for (const inventory of inventories) {
    assert.equal(inventory.sha,manifest.sha);
    assert.deepEqual(inventory.files,files);
    assert.equal(inventory.shards,shards);
  }
  const selected = inventories.flatMap(i => i.selected).sort();
  assert.equal(new Set(selected).size,selected.length);
  if (link || shards > 1) assert.deepEqual(selected,files);
  const byFile = new Map(), byGroup = new Map(), gaps = new Map();
  const total = [{},{}], core = [{},{}];
  const incidents = [];
  for (const file of selected) {
    const group = category(file);
    if (!byGroup.has(group)) byGroup.set(group,[{},{}]);
    const evidence = new Map();
    const pair = ['oracle','candidate'].map((side,index) => {
      const rows = read(`${file}.${side}.jsonl`).split('\n').map(line => JSON.parse(line));
      assert.equal(rows.at(-1)[0],'exit',file);
      const [,code,signal,expired] = rows.at(-1);
      if (signal || code > 1 || rows.some(r => r[0] === 'error') || !rows.some(r => r[0] === 'finish'))
        incidents.push(`${file} ${side}: ${expired ? 'file deadline' : signal || `exit ${code}, outer error`}`);
      if (index) for (const [type,id,,error,output] of rows)
        if (type === 'end') evidence.set(id,[error,output]);
      const cases = decode(rows,side,expired || rows.some(r => r[0] === 'deadline') ? 'timedOut' : 'crashed');
      const titles = rows.find(row => row[0] === 'suite')[2];
      for (const [id,status] of Object.entries(cases)) {
        assert.equal(typeof titles[id], 'string');
        if (coreCase(file,titles[id])) core[index][`${file}:${id}`] = status;
        total[index][`${file}:${id}`] = status;
        byGroup.get(group)[index][`${file}:${id}`] = status;
      }
      return cases;
    });
    assert.deepEqual(Object.keys(pair[0]).sort(),Object.keys(pair[1]).sort(),file);
    byFile.set(file,summarize(...pair));
    for (const [id,status] of Object.entries(pair[0])) {
      if (status !== 'passed' || pair[1][id] === 'passed') continue;
      const reason = cluster(file,pair[1][id],...(evidence.get(id) ?? []));
      gaps.set(reason,(gaps.get(reason) ?? 0)+1);
    }
  }
  const table = (title,entries) => {
    console.log(`\n## ${title}\n\n| Scope | Cases | Oracle | Candidate | Shared | Parity | Candidate only | Gaps | Errors | Timeouts | Crashes | Not run | Skips | Unexercised |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`);
    for (const [name,s] of entries) {
      const parity = s.oracle ? `${(100*s.shared/s.oracle).toFixed(2)}%` : '—';
      console.log(`| ${name} | ${s.total} | ${s.oracle} | ${s.candidate} | ${s.shared} | ${parity} | ${s.only} | ${s.missing} | ${[s.errors,s.timeouts,s.crashes,s.notRun,s.skipped,s.unexercised].map(pair => pair.join('/')).join(' | ')} |`);
    }
  };
  console.log(`# Playwright upstream ${link ? 'baseline' : 'comparison'}\n\n${link ? `[Actions run](${link}) · ` : ''}Playwright 1.62.1 (\`${manifest.sha}\`) · Chromium 151.0.7922.34 · Node 22\n\n${selected.length} of ${files.length} eligible files measured; ${Object.keys(manifest.excluded).length} excluded by [manifest](manifest.json). Paired counts are oracle/candidate. Parity = shared passes / oracle passes. See [method](README.md) for status definitions.`);
  assert.deepEqual(Object.keys(core[0]).sort(),Object.keys(core[1]).sort());
  table('Parity scorecard', [['Full upstream',summarize(...total)],['Core E2E',summarize(...core)]]);
  console.log('\nCore excludes reporter-html, reporter-blob, watch, playwright.ct-*, pause-at-end, babel, decorators and the merged › reporter variants (useIntermediateMergeReport). All remain in Full upstream. Delegated launches earn no candidate credit.');
  table('By category',[['Total',summarize(...total)],...[...byGroup].sort(([a],[b]) => a.localeCompare(b,'en')).map(([key,value]) => [key,summarize(...value)])]);
  console.log('\n## Ranked gap clusters\n\nFirst matching diagnostic or feature family; hypotheses, not confirmed independent defects.\n');
  [...gaps].sort(([a,x],[b,y]) => y-x || a.localeCompare(b,'en')).forEach(([key,n],i) => console.log(`${i+1}. ${key}: ${n}`));
  console.log('\n## Outer runner incidents\n\n' + (incidents.map(i => `- ${i}`).join('\n') || 'None.'));
  table('By file (stem before .spec.ts)',byFile);
  if (link || shards > 1) {
    const inventory = createHash('sha256').update(Object.keys(total[1]).sort().join('\n')).digest('hex');
    assert.equal(inventory,baseline.inventory,'Unexpected pinned Playwright inventory');
    const lost = baseline.passes.filter(id => total[1][id] !== 'passed');
    for (const id of lost) console.log(`- ${id}: ${total[1][id]}`);
    assert.equal(incidents.length,0,'Incomplete upstream runner execution');
    assert.equal(lost.length,0,`Lost ${lost.length} passes from run ${baseline.run}: ${lost.join(', ')}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename)
  report(process.argv[2] || 'results',process.argv[3]);
