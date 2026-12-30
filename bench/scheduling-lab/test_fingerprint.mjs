import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scan} from './fingerprint.mjs';

function spec(t, source, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mw-source-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  for (const [name, text] of Object.entries({'a.spec.ts': source, ...extra}))
    writeFileSync(join(dir, name), text);
  return scan(dir, ['a.spec.ts']);
}

test('static only: follow import aliases, page objects and scoped hooks, ignore dead helpers', t => {
  const rows = spec(t, `
    import {go as visit} from './helper';
    throw new Error('must not execute');
    function unused(p) { p.screenshot(); }
    test.describe('nested', () => {
      test.beforeEach(async ({page}) => page.goto('/secret'));
      test('ui', async ({page}) => { await visit(page); });
    });
    test('api', async ({request: client}) => { await client.get('/private'); });`,
    {'helper.ts': `class Box { run(p) { p.locator('button').click(); } }
      export function go(page) { new Box().run(page); }`});
  assert.equal(rows.length, 2);
  assert.equal(rows[0].body.ui, 0);
  assert.equal(rows[0].graph.ui, 1);
  assert.equal(rows[0].graph.navigation, 1);
  assert.equal(rows[0].graph.visual, 0);
  assert.equal(rows[1].graph.api, 1);
  assert.equal(rows[1].graph.navigation, 0);
  assert.ok(!JSON.stringify(rows).includes('/private'));
});

test('fixture dependencies, recursion and dynamic dispatch remain bounded', t => {
  const rows = spec(t, `
    const test=base.extend({load: async ({page},use)=>{await page.goto('/'); await use(1)},
      start: async ({load},use)=>{await use(load)}});
    function recurse(p) { if (p) recurse(p); p.evaluate(() => 42) }
    test('indirect', async ({start,page}) => {recurse(page); page[key]();});
    test('unrelated', async ({})=>{new Map().get('x')})`);
  assert.equal(rows[0].graph.navigation, 1);
  assert.equal(rows[0].graph.script, 1);
  assert.ok(rows[0].graph.unknown > 0);
  assert.equal(rows[1].graph.api, 0);
  assert.equal(rows[1].graph.navigation, 0);
});

test('follows a published CommonJS fixture rather than stopping at its type stub', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mw-plugin-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const plugin = join(dir, 'node_modules/@grafana/plugin-e2e/dist');
  mkdirSync(plugin, {recursive:true});
  writeFileSync(join(plugin,'index.js'), `var f=require('./page.js'); exports.test=base.extend({page:f.page});`);
  writeFileSync(join(plugin,'page.d.ts'), 'export declare const page: Function;');
  writeFileSync(join(plugin,'page.js'), `const page=async ({page:p},use)=>{await p.goto('/'); await use(p)}; exports.page=page;`);
  writeFileSync(join(dir,'a.spec.ts'),`import {test} from '@grafana/plugin-e2e'; test('plugin',async ({page})=>{});`);
  const [row] = scan(dir, ['a.spec.ts'], plugin);
  assert.equal(row.graph.navigation, 1);
});
