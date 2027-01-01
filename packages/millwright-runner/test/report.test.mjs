import { read } from './read.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

function project(t) {
  const cwd = mkdtempSync(resolve('report-'));
  writeFileSync(resolve(cwd,'package.json'),'{"type":"module"}');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return {
    cwd,
    write: (file, text) => writeFileSync(resolve(cwd, file), text),
    read: (file) => readFileSync(resolve(cwd, file), 'utf8'),
    run: (args, env = {}) =>
      spawnSync(process.execPath, [resolve('src/runner.ts'), ...args], {
        cwd,
        env: { ...process.env, ...env },
        encoding: 'utf8',
        timeout: 15000,
      }),
  };
}

test('last-failed reads before cleanup, distinguishes empty history and leaves it intact in list mode', t => {
  const p = project(t);
  p.write('case.spec.ts',`import {test} from '@playwright/test';test('pass',()=>{});`);
  const args = ['--reporter=json','--last-failed','--pass-with-no-tests'];
  const initial = p.run(args);
  assert.equal(initial.status,0,initial.stderr);
  assert.equal(read(initial.stdout).results.length,1);
  const original = p.read('test-results/.last-run.json');
  const listed = p.run([...args,'--list']);
  assert.equal(listed.status,0,listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).suites,[]);
  assert.equal(p.read('test-results/.last-run.json'),original);
  const empty = p.run(args);
  assert.equal(empty.status,0,empty.stderr);
  assert.deepEqual(read(empty.stdout).results,[]);
  p.write('test-results/.last-run.json','bad json');
  const malformed = p.run(args);
  assert.equal(malformed.status,0,malformed.stderr);
  assert.equal(read(malformed.stdout).results.length,1);
});

test('empty last-failed runs remain empty after a no-tests error', t => {
  const p = project(t);
  p.write('case.spec.ts',`import {test} from '@playwright/test';test('pass',()=>{});`);
  assert.equal(p.run(['--reporter=json']).status,0);
  for (let i=0;i<2;i++) {
    const r = p.run(['--reporter=json','--last-failed']);
    assert.equal(r.status,1,r.stderr);
    assert.match(read(r.stdout).errors[0].message,/No tests found/);
    assert.deepEqual(JSON.parse(p.read('test-results/.last-run.json')),{status:'failed',failedTests:[]});
  }
});

test('CLI browsers define the projects and reject a conflicting project list', t => {
  const p = project(t);
  p.write('case.spec.ts',`import {test} from '@playwright/test';test('pass',()=>{});`);
  const listed = p.run(['--browser=ALL','--list','--reporter=json']);
  assert.equal(listed.status,0,listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).config.projects.map(p=>p.name),['chromium','firefox','webkit']);
  p.write('playwright.config.cjs',`module.exports={projects:[{name:'web'}]};`);
  const conflict = p.run(['--browser=chromium']);
  assert.equal(conflict.status,1);
  assert.match(conflict.stderr,/Cannot use --browser option when configuration file defines projects/);
});

test('a report write error preserves failure history and later reporter callbacks', t => {
  const p = project(t);
  p.write('playwright.config.cjs',`module.exports={reporter:[['json',{outputFile:'.'}],['./report.cjs']]};`);
  p.write('report.cjs',`const log=s=>require('node:fs').appendFileSync('log',s);
    module.exports=class {onError(e){log(e.message.includes('EISDIR')?'error;':'other;')}
      onEnd(r){log(r.status+';')} onExit(){log('exit;')}}`);
  p.write('case.spec.ts',`import {test} from '@playwright/test';test('bad',()=>{throw Error('intentional')});`);
  const r = p.run([]);
  assert.equal(r.status,1);
  assert.equal(p.read('log'),'error;failed;exit;');
  const history = JSON.parse(p.read('test-results/.last-run.json'));
  assert.equal(history.status,'failed');
  assert.equal(history.failedTests.length,1);
});

test('a later JSON reporter includes an earlier report write error', t => {
  const p = project(t);
  p.write('playwright.config.cjs',`module.exports={reporter:[['junit',{outputFile:'.'}],['json']]};`);
  p.write('case.spec.ts',`import {test} from '@playwright/test';test('ok',()=>{});`);
  const r = p.run([]);
  assert.equal(r.status,1);
  const report = read(r.stdout);
  assert.equal(report.stats.expected,1);
  assert.deepEqual(report.errors.map(e=>e.message.split(':')[1].trim()),['EISDIR']);
});

test('a history write error fails the run but still reaches reporter exit and artifact registration', t => {
  const p = project(t);
  p.write('report.cjs',`const log=s=>require('node:fs').appendFileSync('log',s);
    module.exports=class {onError(e){log(e.message.includes('EISDIR')?'error;':'other;')}
      onEnd(r){log(r.status+';')} onExit(){log('exit;')}}`);
  p.write('case.spec.ts',`import {test} from '@playwright/test';import {writeFileSync} from 'node:fs';
    test('pass',({},info)=>writeFileSync(info.outputPath('bundle.js'),'generated'));`);
  const r = p.run(['--reporter=./report.cjs','--last-failed-file=.']);
  assert.equal(r.status,1);
  assert.equal(p.read('log'),'passed;error;exit;');
  const next = p.run(['--reporter=json']);
  assert.equal(next.status,0,next.stdout+next.stderr);
});

test('CLI history overrides environment history and both resolve from cwd', t => {
  const p = project(t);
  p.write('case.spec.ts',`import {test} from '@playwright/test';
    test('pass',()=>{});test('failed',()=>{throw Error('expected')});`);
  const args = ['--workers=1','--reporter=json'];
  const env = {PLAYWRIGHT_LAST_RUN_OUTPUT_FILE:'.cache/env.json'};
  const initial = p.run(args,env);
  assert.equal(initial.status,1,initial.stderr);
  const original = p.read('.cache/env.json');
  assert.throws(()=>p.read('test-results/.last-run.json'),{code:'ENOENT'});
  const rerun = p.run([...args,'--last-failed'],env);
  assert.deepEqual(read(rerun.stdout).results.map(r=>r.title),['failed']);
  p.write('.cache/env.json','{"failedTests":[]}');
  const cli = [...args,'--last-failed','--last-failed-file=.cache/cli.json'];
  assert.equal(read(p.run(cli,env).stdout).results.length,2);
  assert.deepEqual(JSON.parse(p.read('.cache/cli.json')),JSON.parse(original));
  assert.deepEqual(read(p.run(cli,env).stdout).results.map(r=>r.title),['failed']);
  assert.equal(p.read('.cache/env.json'),'{"failedTests":[]}');
});

test('weighted shards allocate remainder to early shards and keep sequential groups intact', t => {
  const p = project(t);
  p.write('a.spec.ts',`import {test} from '@playwright/test';
    for(let i=0;i<3;i++)test('a'+i,()=>{});`);
  p.write('b.spec.ts',`import {test} from '@playwright/test';
    test.describe.configure({mode:'parallel'});
    for(let i=0;i<8;i++)test('b'+i,()=>{});`);
  function selected(shard, weights) {
    const r = p.run(['--workers=1','--reporter=json','--shard='+shard],{PWTEST_SHARD_WEIGHTS:weights});
    assert.equal(r.status,0,r.stderr);
    return read(r.stdout).results.map(a=>a.title);
  }
  assert.deepEqual(selected('1/3','1:2:3'),['a0','a1','a2']);
  assert.deepEqual(selected('2/3','1:2:3'),['b0','b1','b2']);
  assert.deepEqual(selected('3/3','1:2:3'),['b3','b4','b5','b6','b7']);
  assert.deepEqual(selected('1/2','0:1'),[]);
});

test('shard weights are captured after config and before test file evaluation', t => {
  const p = project(t);
  p.write('playwright.config.ts', `process.env.PWTEST_SHARD_WEIGHTS='1:1';export default {};`);
  for (const name of ['a','b']) p.write(name+'.spec.ts', `import {test} from '@playwright/test';
    process.env.PWTEST_SHARD_WEIGHTS='0:1';
    test('${name}',()=>{});`);
  const run = p.run(['--workers=1','--reporter=json','--shard=1/2'],{PWTEST_SHARD_WEIGHTS:'0:1'});
  assert.equal(run.status,0,run.stderr);
  assert.deepEqual(read(run.stdout).results.map(a=>a.title),['a']);
});

test('malformed weights fail before reporters can override the exit status', t => {
  const p = project(t);
  p.write('playwright.config.ts', `export default {reporter:'./reporter.cjs'};`);
  p.write('reporter.cjs', `module.exports=class {
    onEnd(){console.log('reporter ran');return {status:'passed'}}
  }`);
  p.write('a.spec.ts', `import {test} from '@playwright/test';test('a',()=>{});`);
  const invalid = p.run(['--shard=1/2'],{PWTEST_SHARD_WEIGHTS:'1:-1'});
  assert.equal(invalid.status,1);
  assert.match(invalid.stderr,/weights must be non-negative numbers/);
  assert.doesNotMatch(invalid.stdout,/reporter ran/);
  const mismatch = p.run(['--shard=1/2'],{PWTEST_SHARD_WEIGHTS:'1:2:3'});
  assert.equal(mismatch.status,0,mismatch.stderr);
  assert.match(mismatch.stdout,/reporter ran/);
});

test('nested selected roots recognize generated scripts across invocations', t => {
  const p=project(t);
  p.write('playwright.config.ts',`export default {projects:[
    {name:'one',outputDir:'out'}, {name:'two',outputDir:'out/second'}
  ]};`);
  p.write('a.spec.ts',`import {test} from '@playwright/test';
    import {writeFileSync} from 'node:fs';
    test('x',({},info)=>writeFileSync(info.outputPath('bundle.js'),'export default 42'));`);
  for(let i=0;i<2;i++){
    const r=p.run(['--reporter=list','--workers=1']);
    assert.equal(r.status,0,r.stderr+r.stdout);
  }
});

test('rerun ownership survives a change in the worker temporary directory', t => {
  const p=project(t);
  p.write('a.spec.ts',`import {test} from '@playwright/test';
    import {writeFileSync} from 'node:fs';
    test('x',({},info)=>writeFileSync(info.outputPath('bundle.js'),'export default 42'));`);
  for(let i=0;i<2;i++){
    const r=p.run(['--reporter=list'],{TMPDIR:mkdtempSync(resolve(p.cwd,'tmp-'))});
    assert.equal(r.status,0,r.stderr+r.stdout);
  }
});

test('changing the child HOME does not hide generated scripts from the next run', t => {
  const p=project(t);
  p.write('a.spec.ts',`import {test} from '@playwright/test';
    import {writeFileSync} from 'node:fs';
    test('x',({},info)=>writeFileSync(info.outputPath('bundle.js'),'export default 42'));`);
  for(let i=0;i<2;i++){
    const r=p.run(['--reporter=list'],{HOME:mkdtempSync(resolve(p.cwd,'home-'))});
    assert.equal(r.status,0,r.stderr+r.stdout);
  }
});

test('unrelated files added alongside external output during a run are not runner artifacts', t => {
  const p=project(t);
  const dir=mkdtempSync(resolve('external-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=resolve(dir,'important.ts');
  p.write('a.spec.ts',`import {test} from '@playwright/test';
    import {writeFileSync} from 'node:fs';
    test('x',()=>writeFileSync(${JSON.stringify(file)},'keep',{flag:'wx'}));`);
  const first=p.run(['--output='+dir]);
  assert.equal(first.status,0,first.stderr+first.stdout);
  const second=p.run(['--output='+dir]);
  assert.equal(second.status,1);
  assert.match(second.stderr,/unrecognized files/);
  assert.equal(p.read(file),'keep');
});

test('nested external project roots validate their shared intermediate directories on rerun', t => {
  const p=project(t);
  const dir=mkdtempSync(resolve('external-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const projects=['one','two'].map((name,i)=>({name,outputDir:i?resolve(dir,'sub/second'):dir}));
  p.write('playwright.config.ts',`export default ${JSON.stringify({projects})}`);
  p.write('a.spec.ts',`import {test} from '@playwright/test';
    import {writeFileSync} from 'node:fs';
    test('x',({},info)=>writeFileSync(info.outputPath('bundle.js'),'export default 42'));`);
  for(let i=0;i<2;i++){
    const r=p.run(['--reporter=list','--workers=1']);
    assert.equal(r.status,0,r.stderr+r.stdout);
  }
  const child=p.run(['--project=two']);
  assert.equal(child.status,0,child.stderr+child.stdout);
  const all=p.run(['--workers=1']);
  assert.equal(all.status,0,all.stderr+all.stdout);
  const shared=p.run(['--workers=1','--output='+dir]);
  assert.equal(shared.status,0,shared.stderr+shared.stdout);
});

test('an unused external output path cannot claim an unrelated file', t => {
  const p=project(t);
  const dir=mkdtempSync(resolve('external-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=resolve(dir,'second');
  const projects=[{name:'one',outputDir:dir},{name:'two',outputDir:file,testMatch:'never.ts'}];
  p.write('playwright.config.ts',`export default ${JSON.stringify({projects})}`);
  p.write('a.spec.ts',`import {test} from '@playwright/test';
    import {writeFileSync} from 'node:fs';
    test('x',()=>writeFileSync(${JSON.stringify(file)},'keep',{flag:'wx'}));`);
  const first=p.run([]);
  assert.equal(first.status,0,first.stderr+first.stdout);
  const next=p.run([]);
  assert.equal(next.status,1);
  assert.match(next.stderr,/unrecognized files/);
  assert.equal(p.read(file),'keep');
});

test('a configured report outside test output can use a linked reports directory', t => {
  const p=project(t);
  const dir=mkdtempSync(resolve(p.cwd,'dest-'));
  symlinkSync(dir,resolve(p.cwd,'reports'),'dir');
  p.write('playwright.config.ts',`export default {reporter:[['json',{outputFile:'reports/results.json'}]]};`);
  p.write('a.spec.ts',`import {test} from '@playwright/test';test('x',()=>{});`);
  const r=p.run([]);
  assert.equal(r.status,0,r.stderr+r.stdout);
  assert.equal(JSON.parse(p.read(resolve(dir,'results.json'))).stats.expected,1);
});

test('report files in a cleared external output root are recognized on rerun', t => {
  const p=project(t);
  const dir=mkdtempSync(resolve('external-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=resolve(dir,'report.json');
  p.write('playwright.config.ts',`export default {reporter:[['json',{outputFile:${JSON.stringify(file)}}]]};`);
  p.write('a.spec.ts',`import {test} from '@playwright/test';test('x',()=>{});`);
  for(let i=0;i<2;i++){
    const r=p.run(['--output='+dir]);
    assert.equal(r.status,0,r.stderr+r.stdout);
    assert.equal(JSON.parse(p.read(file)).stats.expected,1);
  }
});

test('a missing project takes precedence over reporter construction errors', t => {
  const p=project(t);
  p.write('playwright.config.ts',`export default {projects:[{name:'yes'}]};`);
  p.write('bad.cjs',`module.exports=class {constructor(){throw Error('reporter ran')}}`);
  const r=p.run(['--project=missing','--reporter=./bad.cjs']);
  assert.equal(r.status,1);
  assert.match(r.stderr,/Project\(s\) "missing" not found\. Available projects: "yes"/);
  assert.doesNotMatch(r.stderr,/reporter ran/);
});

test('project diagnostics preserve original name spelling and deduplicate missing names', t => {
  const p=project(t);
  const name='Web\\x';
  p.write('playwright.config.ts',`export default ${JSON.stringify({projects:[{name}]})}`);
  const r=p.run(['--list','--project=unknown','--project=UNKNOWN']);
  assert.equal(r.status,1);
  assert.equal(r.stderr.split('\n')[0],`Error: Project(s) "UNKNOWN" not found. Available projects: "${name}"`);
});

test('reporter construction precedes both cleanup and test discovery', t => {
  const p = project(t);
  p.write('report.cjs',`module.exports=class {constructor(){throw Error('bad reporter')}}`);
  p.write('case.spec.ts',`import {test} from '@playwright/test';
    import {writeFileSync} from 'node:fs';
    writeFileSync('seen','imported');
    test('a',()=>{});`);
  const dir = mkdtempSync(resolve(p.cwd,'artifacts-'));
  writeFileSync(resolve(dir,'data.txt'),'keep');
  const run = p.run(['--reporter=./report.cjs','--output='+dir]);
  assert.equal(run.status,1);
  assert.match(run.stderr,/bad reporter/);
  assert.equal(p.read(resolve(dir,'data.txt')),'keep');
  assert.throws(()=>p.read('seen'),{code:'ENOENT'});
});

test('invalid timeout values stop before reporters, cleanup and test collection', t => {
  const p = project(t);
  p.write('report.cjs',`module.exports=class {constructor(){throw Error('bad reporter')}}`);
  p.write('case.spec.ts',`import {test} from '@playwright/test';test('a',()=>{});`);
  for(const [config,field] of [
    [`{timeout:'1000'}`,'config.timeout'],
    [`{projects:[{}, {timeout:-1}]}`,'config.projects[1].timeout'],
  ]) {
    p.write('playwright.config.ts','export default '+config);
    const run = p.run(['--reporter=./report.cjs','--timeout=500']);
    assert.equal(run.status,1);
    assert.ok(run.stderr.includes('playwright.config.ts: '+field+' must be a non-negative number'),run.stderr);
    assert.doesNotMatch(run.stderr,/bad reporter/);
  }
});

test('a reporter editing its projects array cannot remove scheduled work', t => {
  const p = project(t);
  p.write('playwright.config.ts', `export default {reporter:'./reporter.cjs'};`);
  p.write('reporter.cjs', `module.exports=class {
    onBegin(config,suite){config.projects.pop()}
    onTestEnd(t,r){console.log('outcome',r.status)}
  }`);
  p.write('a.spec.ts', `import {test} from '@playwright/test';test('a',()=>{});`);
  const run = p.run(['--workers=1']);
  assert.equal(run.status,0,run.stderr);
  assert.match(run.stdout,/outcome passed/);
});

test('a deep registration helper owns its declaration without becoming the worker entry point', t => {
  const p = project(t);
  p.write('package.json', '{"type":"module"}');
  p.write('case.spec.ts', `import {test} from '@playwright/test';
import {register} from './helper.js';
Error.stackTraceLimit=50;
register(7,test);`);
  p.write('helper.js', `export function register(depth,test){
  if(depth)return register(depth-1,test);
  test('case',{annotation:{type:'note'}},({},info)=>{
    if(!info.file.endsWith('/helper.js')||info.line!==3||info.column!==3)throw Error('wrong declaration');
  });
}`);
  const list = p.run(['--list']);
  assert.equal(list.status,0,list.stderr);
  assert.match(list.stdout,/helper\.js:3:3 › case/);
  const entry = p.run(['--list','case.spec.ts:4']);
  assert.equal(entry.status,1);
  assert.match(entry.stderr,/No tests found/);
  const result = p.run(['--reporter=json','case.spec.ts','helper.js:3:3']);
  assert.equal(result.status,0,result.stderr+result.stdout);
  const [suite] = JSON.parse(result.stdout).suites;
  assert.equal(suite.title,'case.spec.ts');
  assert.equal(suite.file,'helper.js');
  assert.equal(suite.specs[0].file,'helper.js');
  assert.deepEqual(suite.specs[0].tests[0].annotations[0].location,{file:resolve(p.cwd,'helper.js'),line:3,column:3});
});

test('two entry files sharing a registration helper keep independent snapshot paths', t => {
  const p = project(t);
  p.write('playwright.config.ts', `export default {snapshotPathTemplate:'{testFilePath}-snapshots/{arg}{ext}'};`);
  for (const name of ['left','right']) p.write(name+'.spec.ts',`import {test} from '@playwright/test';
    import {register} from './helper';
    register(test,'${name}');`);
  p.write('helper.ts',`export function register(test,name){
    test('case',({},info)=>{
      const dir=name+'.spec.ts-snapshots';
      if(!info.file.endsWith('/helper.ts'))throw Error('wrong declaration');
      if(!info.snapshotDir.endsWith(dir))throw Error('wrong snapshot directory: '+info.snapshotDir);
      if(!info.snapshotPath('a.txt').endsWith(dir+'/a.txt'))throw Error('wrong template');
    });
  }`);
  const run = p.run(['--workers=1','--reporter=json']);
  assert.equal(run.status,0,run.stderr+JSON.stringify(read(run.stdout).results.map(r=>r.errors)));
  assert.equal(read(run.stdout).results.length,2);
});

test('negated snapshots preserve user output and fail when there is no baseline', t => {
  const p = project(t);
  p.write('package.json','{}');
  p.write('playwright.config.ts',`export default {snapshotPathTemplate:'{arg}{ext}'};`);
  p.write('x.txt','old');
  p.write('case.spec.ts',`import {test,expect} from '@playwright/test';
    import {writeFileSync,readFileSync} from 'node:fs';
    test('different',({},info)=>{
      const path=info.outputPath('x-actual.txt');
      writeFileSync(path,'keep');
      expect('new').not.toMatchSnapshot('x.txt');
      expect(readFileSync(path,'utf8')).toBe('keep');
    });
    test('missing',()=>expect('new').not.toMatchSnapshot('y.txt'));`);
  const run = p.run(['--workers=1','--reporter=json','--update-snapshots']);
  const {results} = read(run.stdout);
  assert.equal(run.status,1);
  assert.deepEqual(results.map(r=>r.status),['passed','failed']);
  assert.match(results[1].error.message,/A snapshot doesn't exist at .*y\.txt/);
});

test('a wall clock jump between screenshots does not exhaust the comparison deadline', t => {
  const p = project(t);
  p.write('package.json','{}');
  p.write('case.spec.ts',`import {test,expect} from '@playwright/test';
    test('clock',async({page},info)=>{
      const png=await page.screenshot({path:info.snapshotPath('x.png')});
      const now=Date.now;
      page.screenshot=async()=>{
        if(Date.now===now)setImmediate(()=>{Date.now=()=>now()+10000});
        return png;
      };
      try { await expect(page).toHaveScreenshot('x.png',{timeout:1000}); }
      finally { Date.now=now; }
    });`);
  const run = p.run(['--workers=1','--reporter=json']);
  assert.equal(run.status,0,run.stderr+JSON.stringify(read(run.stdout).results[0]?.errors));
});

test('negated screenshot mismatches do not write actual artifacts', t => {
  const p = project(t);
  p.write('package.json','{}');
  p.write('case.spec.ts',`import {test,expect} from '@playwright/test';
    import {writeFileSync,readFileSync} from 'node:fs';
    test('same',async({page},info)=>{
      const path=info.outputPath('same-actual.png');
      writeFileSync(path,'keep');
      await page.screenshot({path:info.snapshotPath('same.png',{kind:'screenshot'})});
      await expect.soft(page).not.toHaveScreenshot('same.png',{timeout:1000});
      expect(readFileSync(path,'utf8')).toBe('keep');
    });`);
  const run = p.run(['--workers=1','--reporter=json']);
  assert.equal(run.status,1);
  const [result] = read(run.stdout).results;
  assert.equal(result.errors.length,1);
  assert.match(result.error.message,/Expected result should be different/);
});

test('single snapshot names are labels and joined segments remain inside the snapshot root', t => {
  const p = project(t);
  p.write('case.spec.ts',`import {test,expect} from '@playwright/test';
    import {relative} from 'node:path';
    test('paths',({},info)=>{
      info.snapshotSuffix='os';
      const path=(...args)=>relative(info.snapshotDir,info.snapshotPath(...args));
      expect(path('/home.png')).toBe('-home-os.png');
      expect(path('a/../b.txt')).toBe('a-b-os.txt');
      expect(path('dir','/bar.txt')).toBe('dir/bar-os.txt');
      expect(path('dir','sub/')).toBe('dir/sub-os');
      expect(path('dir','sub','..','bar.txt')).toBe('dir/bar-os.txt');
      expect('content').toMatchSnapshot(['dir','sub/']);
    });`);
  const run = p.run(['--reporter=json','--update-snapshots']);
  assert.equal(run.status,0,run.stderr+JSON.stringify(read(run.stdout).results[0]?.errors));
  assert.equal(p.read('case.spec.ts-snapshots/dir/sub-os'),'content');
});

test('snapshot paths distinguish project suffixes, kinds and segmented names', t => {
  const p = project(t);
  p.write('playwright.config.ts',`export default {projects:[{name:'Web Kit'}]};`);
  p.write('case.spec.ts',`import {test} from '@playwright/test';
    import {writeFileSync} from 'node:fs';
    import {relative} from 'node:path';
    test.describe('a suite',()=>test('case',({},info)=>{
      info.snapshotSuffix='suffix';
      const path=(...args)=>relative(info.snapshotDir,info.snapshotPath(...args));
      const paths=[path('bar.txt'),path('test','path','bar.txt'),path('dir/bar.txt'),
        path(),path(),path('a.aria.yml',{kind:'aria'}),path('card.png',{kind:'screenshot'})];
      info.snapshotSuffix='';
      paths.push(path('bar.txt'));
      writeFileSync('paths',JSON.stringify(paths));
    }));`);
  const run = p.run(['--reporter=json']);
  assert.equal(run.status,0,run.stderr+JSON.stringify(read(run.stdout).results.map(r=>r.errors)));
  assert.deepEqual(JSON.parse(p.read('paths')),[
    'bar-Web-Kit-suffix.txt','test/path/bar-Web-Kit-suffix.txt','dir-bar-Web-Kit-suffix.txt',
    'a-suite-case-1-Web-Kit-suffix.txt','a-suite-case-1-Web-Kit-suffix.txt',
    'a.aria.yml','card-Web-Kit-suffix.png','bar-Web-Kit.txt',
  ]);
});

test('snapshot kind templates override the project template and match the written baseline', t => {
  const p = project(t);
  p.write('playwright.config.ts',`export default {name:'web',snapshotPathTemplate:'all/{arg}{ext}',
    expect:{toHaveScreenshot:{pathTemplate:'images/{arg}{ext}'},
      toMatchAriaSnapshot:{pathTemplate:'aria/{arg}-{projectName}{ext}'}}};`);
  p.write('case.spec.ts',`import {test,expect} from '@playwright/test';
    import {writeFileSync} from 'node:fs';
    import {relative} from 'node:path';
    test('case',async({},info)=>{
      const paths=[['text 1.txt'],['icon.png',{kind:'screenshot'}],['button.aria.yml',{kind:'aria'}]];
      writeFileSync('paths',JSON.stringify(paths.map(args=>relative(process.cwd(),info.snapshotPath(...args)))));
      expect('content').toMatchSnapshot('text 1.txt');
      expect(info.snapshotPath()).toContain('case-1.txt');
      expect('anonymous').toMatchSnapshot();
      expect(info.snapshotPath()).toContain('case-2.txt');
    });`);
  const run = p.run(['--reporter=json','--update-snapshots']);
  assert.equal(run.status,0,run.stderr+JSON.stringify(read(run.stdout).results.map(r=>r.errors)));
  assert.deepEqual(JSON.parse(p.read('paths')),['all/text-1.txt','images/icon.png','aria/button-web.aria.yml']);
  assert.equal(p.read('all/text-1.txt'),'content');
  assert.equal(p.read('all/case-1.txt'),'anonymous');
});

test('screenshot and ARIA matchers write the paths previewed by testInfo', t => {
  const p = project(t);
  p.write('playwright.config.ts',`export default {expect:{
    toHaveScreenshot:{pathTemplate:'shots/{arg}{ext}'},
    toMatchAriaSnapshot:{pathTemplate:'aria/{arg}{ext}'}
  }};`);
  p.write('case.spec.ts',`import {test,expect} from '@playwright/test';
    import {existsSync} from 'node:fs';
    test('case',async({page},info)=>{
      await page.setContent('<button>Ready</button>');
      const image=info.snapshotPath('one_two','card.png',{kind:'screenshot'});
      const tree=info.snapshotPath('one_two.aria.yml',{kind:'aria'});
      await expect(page).toHaveScreenshot(['one_two','card.png']);
      await expect(page.locator('body')).toMatchAriaSnapshot({name:'one_two.aria.yml'});
      expect(existsSync(image)).toBe(true);
      expect(existsSync(tree)).toBe(true);
    });`);
  const run = p.run(['--workers=1','--reporter=json','--update-snapshots']);
  assert.equal(run.status,0,run.stderr+JSON.stringify(read(run.stdout).results.map(r=>r.errors)));
  assert.match(p.read('aria/one-two.aria.yml'),/Ready/);
  assert.ok(p.read('shots/one_two/card.png').includes('PNG'));
});

test('unknown snapshot kinds report the invalid kind', t => {
  const p = project(t);
  p.write('case.spec.ts',`import {test} from '@playwright/test';
    test('invalid',({},info)=>{info.snapshotPath('foo',{kind:'bar'})});`);
  const run = p.run(['--reporter=json']);
  assert.equal(run.status,1);
  assert.match(read(run.stdout).results[0].error.message,/testInfo\.snapshotPath: unknown kind "bar"/);
});

test('snapshot access works through a transparent testInfo proxy', t => {
  const p = project(t);
  p.write('case.spec.ts',`import {test} from '@playwright/test';
    test('proxy',({},info)=>{
      const proxy = new Proxy(info,{});
      if (proxy.snapshotDir!==info.snapshotDir || proxy.snapshotPath('x.txt')!==info.snapshotPath('x.txt'))
        throw Error('inconsistent snapshot paths');
    });`);
  const run = p.run(['--workers=1','--reporter=json']);
  assert.equal(run.status,0,run.stderr+JSON.stringify(read(run.stdout).results.map(r=>r.errors)));
});

test('explicit error frames retain their columns even when pointing at an assignment', t => {
  const p = project(t);
  p.write('package.json','{"type":"commonjs"}');
  p.write('case.spec.js',`const x = 1;
const {test}=require('@playwright/test');
test('explicit',()=>{
  const e=Error('boom');
  e.stack='Error: boom\\n    at '+__filename+':1:9';
  throw e;
});`);
  const run = p.run(['--workers=1','--reporter=json']);
  assert.equal(run.status,1);
  const error = JSON.parse(run.stdout).suites[0].specs[0].tests[0].results[0].error;
  assert.deepEqual(error.location,{file:resolve(p.cwd,'case.spec.js'),line:1,column:9});
  assert.match(error.stack,/case\.spec\.js:1:9$/);
});

test('reading a native assignment stack before rethrow keeps its mapped position', t => {
  const p = project(t);
  p.write('package.json','{"type":"commonjs"}');
  p.write('case.spec.js',`const foo=1;
try {
foo    = 2;
} catch(e) { require('fs').writeFileSync('seen',e.stack);throw e; }`);
  const run = p.run(['--list','--reporter=json']);
  assert.equal(run.status,1);
  const [error] = JSON.parse(run.stdout).errors;
  assert.deepEqual(error.location,{file:resolve(p.cwd,'case.spec.js'),line:3,column:4});
  assert.match(p.read('seen'),/case\.spec\.js:3:4\)/);
});

test('assignment locations survive a single CommonJS stack frame', t => {
  const p = project(t);
  p.write('package.json','{"type":"commonjs"}');
  p.write('case.spec.js',`Error.stackTraceLimit=1;
const foo=1;
foo    = 2;`);
  const run = p.run(['--list','--reporter=json']);
  assert.equal(run.status,1);
  const [error] = JSON.parse(run.stdout).errors;
  assert.deepEqual(error.location,{file:resolve(p.cwd,'case.spec.js'),line:3,column:4});
});

test('a supplied TypeError stack is authoritative even if it resembles a native assignment', t => {
  const p = project(t);
  p.write('package.json','{"type":"commonjs"}');
  p.write('case.spec.js',`const x = 1;
const {test}=require('@playwright/test');
test('custom',()=>{
  const e=TypeError('boom');
  e.stack='TypeError: boom\\n    at custom ('+__filename+':1:9)';
  throw e;
});
test('nested',()=>{
  const e=TypeError('Assignment to constant variable.');
  e.stack=e+'\\n    at custom ('+__filename+':12:5)';
  throw e;
  x = 2;
});`);
  const run = p.run(['--workers=1','--reporter=json']);
  assert.equal(run.status,1);
  const errors = JSON.parse(run.stdout).suites[0].specs.map(s=>s.tests[0].results[0].error);
  assert.deepEqual(errors.map(e=>[e.location.line,e.location.column]),[[1,9],[12,5]]);
});

test('list diagnostics map assignment operators to their original source position', t => {
  const p = project(t);
  p.write('package.json','{"type":"commonjs"}');
  for (const [statement,column] of [
    ['foo    = 1',6],
    ['foo\n    += 3',6],
    ['obj.x  = 2',8],
    ['foo /* comment */ = 3',7],
    ['throw Error("not an assignment =")',9],
  ]) {
    p.write('case.spec.js',`const foo=1,obj=null;\n  ${statement};\n`);
    const run = p.run(['--list','--reporter=json']);
    assert.equal(run.status,1);
    const [error] = JSON.parse(run.stdout).errors;
    assert.deepEqual(error.location,{file:resolve(p.cwd,'case.spec.js'),line:2,column});
    assert.match(error.stack,new RegExp(`case.spec.js:2:${column}\\)?$`));
    assert.equal(error.snippet.split('\n').find(line=>line.endsWith('^')).split('|')[1].indexOf('^'),column);
  }
});

test('terminal listing reports unowned errors during collection', t => {
  const p = project(t);
  p.write('package.json', '{"type":"module"}');
  p.write('case.spec.ts', `import {test} from '@playwright/test';
Promise.reject(Error('collection rejection'));
await new Promise(r=>setImmediate(r));
test('a',()=>{});`);
  const run = p.run(['--list']);
  assert.equal(run.status,1);
  assert.match(run.stderr,/Error: collection rejection/);
  assert.match(run.stderr,/case\.spec\.ts:2:16/);
});

test('fatal list collection constructs reporters without starting or finishing the run', t => {
  const p = project(t);
  p.write('package.json', '{"type":"module"}');
  p.write('playwright.config.ts', `export default {reporter:'./reporter.cjs'};`);
  p.write('reporter.cjs', `const note=x=>require('fs').appendFileSync('events',x+';');
    module.exports=class {
      constructor(){note('constructed')}
      onBegin(){note('begin')}
      onError(){note('error')}
      onEnd(){note('end');return {status:'passed'}}
      onExit(){note('exit')}
    }`);
  p.write('case.spec.ts', `import {test} from '@playwright/test';
Promise.reject(Error('fatal rejection'));
await new Promise(r=>setImmediate(r));
test('a',()=>{});`);
  p.write('events','');
  const run = p.run(['--list']);
  assert.equal(run.status,1);
  assert.match(run.stderr,/Error: fatal rejection/);
  assert.equal(p.read('events'),'constructed;');
});

test('invalid shard weights cannot start a test', t => {
  const p = project(t);
  p.write('a.spec.ts',`import {test} from '@playwright/test';test('body',()=>console.log('ran body'));`);
  for (const [weights,args,reason] of [
    ['1:-1',[],/weights must be non-negative numbers/],
    ['1:2',['--shard=1/3'],/number of weights must match the shard total of 3/],
  ]) {
    const r = p.run(args,{PWTEST_SHARD_WEIGHTS:weights});
    assert.equal(r.status,1);
    assert.match(r.stdout+r.stderr,reason);
    assert.doesNotMatch(r.stdout,/ran body/);
  }
});

test('reported worker capacity reflects concurrent projects and the largest runnable phase', t => {
  const p = project(t);
  p.write('playwright.config.ts', `export default {workers:8,metadata:{build:'local'},projects:[
    {name:'left',workers:1},{name:'right',workers:2},
    {name:'after',workers:1,dependencies:['left','right']},
  ]}`);
  p.write('x.spec.ts', `import {test} from '@playwright/test';
    test.describe.configure({mode:'parallel'});
    for(let i=0;i<3;i++) test(String(i),({},info)=>{
      console.log([info.config.workers, info.config.metadata?.actualWorkers, info.config.metadata?.build].join(':'));
    });`);
  const run = p.run(['--reporter=list'], { PW_TEST_REPORTER: 'json', PLAYWRIGHT_JSON_OUTPUT_NAME: 'run.json' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Running 9 tests using 3 workers/);
  const r = read(p.read('run.json'));
  assert.equal(r.config.metadata.actualWorkers, 3);
  assert.deepEqual(r.results.map(t => t.stdout[0].text.trim()), Array(9).fill('8:3:local'));
});

test('text summary and supplementary JSON agree on retries, skips and failures', (t) => {
  const p = project(t);
  p.write(
    'a.spec.js',
    `import { test } from '@playwright/test';
test.describe('nested', () => {
  test('retry', ({}, info) => { if (!info.retry) throw Error('first'); });
  test.skip('skip', () => {});
  test('fail', () => { throw Error('last'); });
  test('pass', () => console.log('hello'));
});`,
  );
  const r = p.run(['--retries=1'], { PW_TEST_REPORTER: 'json', PLAYWRIGHT_JSON_OUTPUT_NAME: 'result.json' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Running 4 tests using 1 worker/);
  assert.match(r.stdout, /1\) a.spec.js:5:/);
  assert.match(r.stdout, /1 failed[\s\S]+1 flaky[\s\S]+1 skipped[\s\S]+1 passed/);
  const json = JSON.parse(p.read('result.json'));
  assert.equal(json.stats.flaky, 1);
  assert.equal(json.suites[0].suites[0].specs[0].tests[0].results.length, 2);
});

test('boxed fixtures clean up without adding teardown steps to the reporter', t => {
  const p = project(t);
  p.write('a.spec.ts', `import {test as base} from '@playwright/test';
    import {appendFileSync} from 'node:fs';
    const test = base.extend({
      hidden:[async ({},use) => { await use(1); appendFileSync('closed','hidden'); }, {box:true}],
      self:[async ({},use) => { await use(2); appendFileSync('closed','self'); }, {box:'self'}],
      visible:async ({}, use) => use(3),
    });
    test('steps', ({baseURL, browserName, hidden, self, visible}) => {});`);
  p.write('steps.cjs', `module.exports = class {
    onStepBegin(t,r,s) {
      if (s.category === 'fixture') require('node:fs').appendFileSync('steps', s.title+';');
    }
  }`);
  const r = p.run(['--reporter=./steps.cjs']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(p.read('closed'), 'selfhidden');
  assert.equal(p.read('steps'), 'Fixture "visible";Fixture "visible";');
});

test('reporters receive ordered steps and both streams without contaminating stdout', (t) => {
  const p = project(t);
  p.write(
    'a.spec.ts',
    `import { test } from '@playwright/test';
test('streams', async () => test.step('log', async () => { console.log('out'); console.error('err'); }));`,
  );
  p.write(
    'custom.cjs',
    `const log = x => require('node:fs').appendFileSync('events', x);
module.exports = class {
  onStepBegin(t,r,s) { log('+' + s.title); }
  onStepEnd(t,r,s) { log('-' + s.title); }
  onStdOut(chunk) { log(chunk); }
  onStdErr(chunk) { log(chunk); }
  onEnd() { log('end'); }
}`,
  );
  p.write(
    'playwright.config.cjs',
    `module.exports = { reporter: [['./custom.cjs'], ['json'], ['junit', {outputFile:'j.xml'}]] };`,
  );
  const r = p.run([]);
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(r.stdout).suites[0].specs[0].tests[0].results[0];
  assert.deepEqual(result.stderr, [{ text: 'err\n' }]);
  assert.match(p.read('events'), /\+logout\nerr\n-log.*end/);
  assert.match(p.read('j.xml'), /<system-out>[\s\S]*out/);
});

test('test list narrows projects and resolves a TSX helper from a JS specifier', (t) => {
  const p = project(t);
  p.write('playwright.config.cjs', `module.exports={projects:[{name:'one'},{name:'two'}]}`);
  p.write('helper.tsx', `export function value(): number { return 3; }`);
  p.write(
    'a.spec.ts',
    `import {test,expect} from '@playwright/test';
import {value} from './helper.js';
test.describe('group',()=>test('selected',()=>expect(value()).toBe(3)));
test('other',()=>{throw Error('unexpected')});`,
  );
  p.write('include.txt', '[two] › a.spec.ts:3:27 › group\n');
  const run = p.run(['--test-list=include.txt', '--reporter=json']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(
    read(run.stdout).results.map((r) => [r.title, r.project.name]),
    [['selected', 'two']],
  );
});

test('expired hook output is isolated and a throwing TypeScript reporter cannot break finalization', (t) => {
  const p = project(t);
  p.write(
    'bad reporter.ts',
    `import {appendFileSync} from 'node:fs';
export default class Reporter {
 constructor(options: object) { Object.keys(options) }
 onStdOut(){throw Error('reporter broke')}
 onStepEnd(t,r,s){appendFileSync('events', t.title+':'+s.title+';')}
 onEnd(){appendFileSync('events','end;')}
 onExit(){appendFileSync('events','exit;')}
}`,
  );
  p.write(
    'a.spec.ts',
    `import {test} from '@playwright/test';
const wait = ms=>new Promise(r=>setTimeout(r,ms));
test.beforeEach(async ({},i)=>{if(i.title==='short'){i.setTimeout(40);await wait(100);console.log('late');await test.step('late',async()=>{})}});
test('short',()=>{});test('next',async ()=>{process.stdout.write('e9','hex');await wait(200)});`,
  );
  const r = p.run(['--reporter=json,./bad reporter.ts']);
  assert.match(r.stderr, /reporter broke/);
  const report = JSON.parse(r.stdout);
  assert.equal(report.results, undefined);
  assert.deepEqual(report.suites[0].specs[1].tests[0].results[0].stdout, [{ buffer: '6Q==' }]);
  assert.equal(p.read('events'),
    'short:beforeEach hook;short:Before Hooks;short:After Hooks;short:Worker Cleanup;'+
    'next:beforeEach hook;next:Before Hooks;next:After Hooks;end;exit;');
  assert.doesNotMatch(p.read('events'), /next:late/);
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_env_overlay
test('worker environment, custom file locations, body-only attachments and module strings', (t) => {
  const p = project(t);
  p.write('playwright.config.js', `export default {testMatch:'**/*.case.ts'}`);
  p.write(
    'a.case.ts',
    `import {test,expect} from '@playwright/test';
import {existsSync} from 'node:fs';
const text = 'module.exports require(';process.env.KEY = process.env.TEST_WORKER_INDEX;
test('a@b @tag',async({},i)=>{expect(process.env.KEY).toBe(String(i.workerIndex));await i.attach('data',{body:Buffer.from('test')});expect(existsSync(i.outputPath('attachments','0-data'))).toBe(false)});`,
  );
  const r = p.run(['--reporter=json']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const spec = JSON.parse(r.stdout).suites[0].specs[0];
  assert.equal(spec.line, 4);
  assert.deepEqual(spec.tags, ['tag']);
});

test('reporter run timing includes global setup and collection', (t) => {
  const p = project(t);
  p.write('playwright.config.cjs', `module.exports={globalSetup:'./setup.cjs',reporter:'./report.cjs'}`);
  p.write('setup.cjs', `module.exports=()=>{require('node:fs').writeFileSync('start',String(Date.now()))}`);
  p.write('report.cjs', `module.exports=class {onEnd({startTime,duration}){
    const fs=require('node:fs');
    const setup=Number(fs.readFileSync('start','utf8'));
    fs.writeFileSync('measured',JSON.stringify([startTime.getTime(),setup,duration]));
    if(startTime.getTime()>setup)return {status:'failed'};
  }}`);
  p.write('a.spec.ts', `import {test} from '@playwright/test';test('ok',()=>{})`);
  const r = p.run([]);
  const [start,setup,duration] = JSON.parse(p.read('measured'));
  assert.ok(start <= setup && setup <= start+duration, JSON.stringify({start,setup,duration}));
  assert.equal(r.status,0);
});

test('setup failures precede focus validation and list mode bypasses setup', (t) => {
  const p = project(t);
  p.write('playwright.config.cjs', `module.exports={globalSetup:'./setup.js',forbidOnly:true}`);
  p.write('setup.js', `export default ()=>{throw Error('setup ran')}`);
  p.write(
    'a.spec.js',
    `import {test} from '@playwright/test';console.log('collecting');test.only('focus',()=>{});`,
  );
  const r = p.run([]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /setup ran/);
  assert.doesNotMatch(r.stdout, /collecting/);
  p.write('setup.js', `export default ()=>{}`);
  const focused = p.run([]);
  assert.match(focused.stderr, /Error: item focused with '\.only' is not allowed due to the 'forbidOnly' option in 'playwright\.config\.cjs': "a\.spec\.js focus"/);
  assert.match(focused.stderr, /at a\.spec\.js:1/);
  assert.match(focused.stderr, /test\.only\('focus'/);
  assert.match(focused.stdout, /collecting/);
  p.write('playwright.config.cjs', `module.exports={}`);
  assert.match(p.run(['--list']).stdout, /collecting/);
});

test('project glob, grep, shard, beforeAll skip, inherited options and slow budget', (t) => {
  const p = project(t);
  p.write(
    'playwright.config.cjs',
    `module.exports={projects:[{name:'Chrome',grep:/run/,grepInvert:/other/,use:{n:7,configured:7}}],shard:{current:1,total:2}}`,
  );
  p.write(
    'a.spec.ts',
    `import {test as base,expect} from '@playwright/test';
const test=base.extend({n:[1,{option:true}],configured:[1,{option:true}]}).extend({n:2,configured:[2,{option:true}]});
test.describe('run',()=>{test.beforeAll(()=>test.skip());test('a',()=>{});test('b',()=>{throw Error()})});
test('run c',({n,configured},i)=>{test.slow();test.slow();expect(i.timeout).toBe(90000);expect(n).toBe(2);expect(configured).toBe(7)});
test('run other',()=>{throw Error()});test('outside',()=>{throw Error()});`,
  );
  const r = p.run(['--project=ch*', '--reporter=json']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const { stats } = JSON.parse(r.stdout);
  assert.deepEqual([stats.skipped, stats.expected], [2, 1]);
});

test('webServer array waits for readiness and closes its process group', (t) => {
  const p = project(t);
  p.write(
    'server.cjs',
    `require('node:fs').writeFileSync('pid',String(process.pid));require('node:http').createServer((req,res)=>res.end(process.env.VALUE)).listen(38761)`,
  );
  p.write(
    'playwright.config.cjs',
    `module.exports={webServer:[{command:'node server.cjs',env:{VALUE:'ready'},url:'http://localhost:38761',timeout:3000},{command:'exit 1',port:38761,reuseExistingServer:true}]}`,
  );
  p.write(
    'a.spec.ts',
    `import {test,expect} from '@playwright/test';test('ready',async()=>expect(await (await fetch('http://localhost:38761')).text()).toBe('ready'))`,
  );
  const r = p.run([]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.throws(() => process.kill(Number(p.read('pid')), 0), { code: 'ESRCH' });
});

// @provenance verification: examples
// @provenance rule: rule_mw_virtual_artifact_scoping
test('retained trace survives explicit close and records video and HAR', (t) => {
  const p = project(t);
  p.write(
    'playwright.config.cjs',
    `module.exports={use:{trace:'retain-on-failure',video:'on',recordHar:{path:'network.har'}}}`,
  );
  p.write(
    'a.spec.ts',
    `import {test} from '@playwright/test';test('close',async({page,context})=>{await page.setContent('hello');await context.close();throw Error('after close')})`,
  );
  const r = p.run(['--reporter=json']);
  const result = JSON.parse(r.stdout).suites[0].specs[0].tests[0].results[0];
  assert.match(result.error.message, /after close/);
  assert.deepEqual(result.attachments.map((a) => a.name).sort(), ['error-context', 'har', 'trace', 'video']);
  const markdown = result.attachments.find((a) => a.name === 'error-context');
  assert.match(readFileSync(markdown.path, 'utf8'), /after close/);
  for (const a of result.attachments) {
    assert.ok(readFileSync(a.path).length);
  }
});

test('an undefined suite override preserves project HAR capture', (t) => {
  const p = project(t);
  p.write('playwright.config.cjs', `module.exports={use:{recordHar:{path:'project.har'}}}`);
  p.write('a.spec.ts', `import {test} from '@playwright/test';
    test.use({recordHar:undefined});
    test('capture',async({page})=>page.setContent('ok'));`);
  const r = p.run(['--reporter=json']);
  assert.equal(r.status,0,r.stdout);
  const result = JSON.parse(r.stdout).suites[0].specs[0].tests[0].results[0];
  assert.deepEqual(result.attachments.map(a=>a.name),['har']);
  assert.ok(JSON.parse(p.read('project.har')).log);
});

test('first-failure screenshot respects fullPage and retry', (t) => {
  const p = project(t);
  p.write(
    'playwright.config.cjs',
    `module.exports={retries:1,use:{screenshot:{mode:'on-first-failure',fullPage:true}}}`,
  );
  p.write(
    'a.spec.ts',
    `import {test} from '@playwright/test';test('fail',async({page})=>{await page.setContent('<main style="height:1800px">hi</main>');throw Error('fail')})`,
  );
  const r = p.run(['--reporter=json']);
  const [first, retry] = JSON.parse(r.stdout).suites[0].specs[0].tests[0].results;
  assert.ok(readFileSync(first.attachments.find((a) => a.name === 'screenshot').path).readUInt32BE(20) >= 1800);
  assert.deepEqual(retry.attachments.map(a => a.name), ['error-context']);
});

test('a global setup timeout runs teardown without starting discovery or duplicating reporters', (t) => {
  const p = project(t);
  p.write('playwright.config.cjs', `module.exports={globalSetup:'./setup.cjs',globalTeardown:'./end.cjs',reporter:'./report.cjs'}`);
  p.write('setup.cjs', `module.exports=()=>new Promise(()=>{})`);
  p.write('end.cjs', `module.exports=()=>require('node:fs').appendFileSync('log','teardown;')`);
  p.write('report.cjs', `const log=s=>require('node:fs').appendFileSync('log',s);
    module.exports=class{
      onBegin(){log('begin;')}
      onError(e){require('node:fs').appendFileSync('errors',e.message)}
      onEnd(r){log(r.status+';')}
      onExit(){log('exit;')}
    }`);
  p.write('case.spec.ts', `import {appendFileSync} from 'node:fs';appendFileSync('log','collected;')`);
  const r = p.run(['--global-timeout=500']);
  assert.equal(r.status,1);
  assert.equal(p.read('log'),'teardown;begin;timedout;exit;');
  assert.match(p.read('errors'),/Timed out waiting 0\.5s for the global setup to run/);
});

test('teardown releasing a timed out setup cannot start another setup hook', t => {
  const p = project(t);
  p.write('playwright.config.cjs', `module.exports={globalSetup:['./a.cjs','./b.cjs'],globalTeardown:'./end.cjs'}`);
  p.write('a.cjs', `require('./b.cjs');module.exports=()=>new Promise(resolve=>global.release=resolve)`);
  p.write('b.cjs', `module.exports=()=>require('node:fs').appendFileSync('log','late;')`);
  p.write('end.cjs', `module.exports=async()=>{
    global.release();
    await new Promise(resolve=>setImmediate(resolve));
    require('node:fs').appendFileSync('log','cleanup;');
  }`);
  p.write('case.spec.ts', `throw Error('collected after timeout')`);
  const r = p.run(['--global-timeout=500']);
  assert.equal(r.status,1);
  assert.equal(p.read('log'),'cleanup;');
  assert.match(r.stderr,/Timed out waiting/);
});

test('a stalled teardown after setup timeout does not report a worker crash', t => {
  const p = project(t);
  p.write('playwright.config.cjs', `module.exports={globalSetup:'./setup.cjs',globalTeardown:'./end.cjs'}`);
  p.write('setup.cjs', `module.exports=()=>new Promise(()=>{})`);
  p.write('end.cjs', `module.exports=()=>{
    require('node:fs').appendFileSync('log','teardown;');
    return new Promise(()=>{});
  }`);
  p.write('case.spec.ts', `throw Error('collected after timeout')`);
  const r = p.run(['--global-timeout=500','--reporter=json']);
  assert.equal(r.status,1);
  assert.equal(p.read('log'),'teardown;');
  const errors = JSON.parse(r.stdout).errors.map(e=>e.message);
  assert.equal(errors.length,2);
  assert.match(errors[0],/Timed out waiting 0\.5s for the global setup to run/);
  assert.match(errors[1],/Timed out waiting 0\.5s for the teardown for global teardown to run/);
});

test('expired setup still lets synchronous teardown finish its work', t => {
  const p = project(t);
  p.write('playwright.config.cjs', `module.exports={globalSetup:'./setup.cjs',globalTeardown:'./end.cjs'}`);
  p.write('setup.cjs', `module.exports=()=>new Promise(()=>{})`);
  p.write('end.cjs', `module.exports=()=>{
    const end=performance.now()+200;
    while(performance.now()<end){}
    require('node:fs').writeFileSync('cleaned','done');
  }`);
  p.write('case.spec.ts', `throw Error('collected after timeout')`);
  const r = p.run(['--global-timeout=500','--reporter=json']);
  assert.equal(r.status,1);
  assert.equal(p.read('cleaned'),'done');
  assert.ok(JSON.parse(r.stdout).errors.every(e=>e.message.includes('Timed out waiting')));
});

test('a suspended teardown import after timeout does not invent a host error', t => {
  const p = project(t);
  p.write('playwright.config.cjs', `module.exports={globalSetup:'./setup.cjs',globalTeardown:'./end.mjs'}`);
  p.write('setup.cjs', `module.exports=()=>new Promise(()=>{})`);
  p.write('end.mjs', `await new Promise(()=>{});export default ()=>{};`);
  p.write('case.spec.ts', `throw Error('collected after timeout')`);
  const r = p.run(['--global-timeout=500','--reporter=json']);
  assert.equal(r.status,1);
  assert.deepEqual(JSON.parse(r.stdout).errors.map(e=>e.message),[
    'Timed out waiting 0.5s for the global setup to run',
    'Timed out waiting 0.5s for the teardown for global teardown to run',
  ]);
});

test('a starving teardown cannot claim a second global setup timeout', t => {
  const p = project(t);
  p.write('playwright.config.cjs', `module.exports={globalSetup:'./setup.cjs',globalTeardown:'./end.cjs'}`);
  p.write('setup.cjs', `module.exports=()=>new Promise(()=>{})`);
  p.write('end.cjs', `module.exports=async()=>{
    require('node:fs').writeFileSync('entered',String(Date.now()));
    while(true)await Promise.resolve();
  }`);
  p.write('case.spec.ts', `throw Error('collected after timeout')`);
  const r = p.run(['--global-timeout=1500','--reporter=json']);
  assert.equal(r.status,1);
  assert.ok(Date.now()-Number(p.read('entered'))<1000);
  assert.equal(JSON.parse(r.stdout).errors.length,2);
});

test('a timeout leaves unstarted tests out of failure history', t => {
  const p = project(t);
  p.write('case.spec.ts',`import {test} from '@playwright/test';
    test('pass',()=>{});
    test('hang',()=>new Promise(()=>{}));
    test('tail',()=>{});`);
  const r = p.run(['--workers=1','--global-timeout=1000','--reporter=json']);
  assert.equal(r.status,1,r.stderr);
  const report = read(r.stdout);
  assert.deepEqual(report.results.map(r=>r.title),['pass','hang']);
  assert.deepEqual(JSON.parse(p.read('test-results/.last-run.json')),{status:'timedout',failedTests:[]});
  assert.equal(report.suites[0].specs[2].tests[0].status,'skipped');
});

test('global timeout cancels retries and finishes reporters exactly once', (t) => {
  const p = project(t);
  p.write(
    'report.cjs',
    `const log=s=>require('node:fs').appendFileSync('log',s);module.exports=class{onTestBegin(){log('begin;')}async onEnd(){log('end;');await new Promise(r=>setTimeout(r,50))}onExit(){log('exit;')}}`,
  );
  p.write('a.spec.ts', `import {test} from '@playwright/test';test('wait',()=>new Promise(()=>{}))`);
  const r = p.run(['--global-timeout=300', '--retries=20', '--reporter=./report.cjs']);
  assert.equal(r.status, 1);
  assert.equal(p.read('log'), 'begin;end;exit;');
});

test('beforeAll failure reports a workerless skip only inside its suite', (t) => {
  const p = project(t);
  p.write(
    'a.spec.ts',
    `import {test} from '@playwright/test';test.describe('group',()=>{test.beforeAll(()=>{throw Error('bad')});test('first',()=>{});test('blocked',()=>{})});test('other',()=>{});`,
  );
  const r = p.run(['--reporter=json']);
  const file = JSON.parse(r.stdout).suites[0];
  const blocked = file.suites[0].specs[1];
  assert.equal(r.status, 1);
  assert.equal(file.suites[0].specs[0].ok, false);
  assert.equal(blocked.ok, true);
  assert.deepEqual(blocked.tests[0].results.map(a=>[a.status,a.workerIndex,a.parallelIndex,a.duration]),
    [['skipped',-1,-1,0]]);
  assert.equal(file.specs[0].ok, true);
});

test('JUnit removes terminal formatting and forbidden XML characters and preserves the step frame', (t) => {
  const p = project(t);
  p.write(
    'a.spec.ts',
    `import {test} from '@playwright/test';\ntest('frame',async()=>test.step('inner',async()=>{\n console.log('\\x00\\x1b[31mred\\x1b[0m'); throw Error('\\x1b[32mexpect(a).toBe(b)\\x1b[0m')\n}));`,
  );
  const r = p.run(['--reporter=junit']);
  assert.match(r.stdout, /<failure .*type="expect.toBe"/);
  assert.doesNotMatch(r.stdout, /[\x00\x1b]/);
  assert.match(r.stdout, /a.spec.ts:3:/);
});

test('rejected route fails its attempt instead of hanging the navigation', (t) => {
  const p = project(t);
  p.write(
    'a.spec.ts',
    `import {test} from '@playwright/test';test('route',async({page})=>{await page.route('**/*',async()=>{throw Error('broken route')});await page.goto('http://route.invalid/')})`,
  );
  const r = p.run(['--timeout=2500', '--reporter=json']);
  const result = JSON.parse(r.stdout).suites[0].specs[0].tests[0].results[0];
  assert.equal(result.status, 'failed');
  assert.match(result.error.message, /broken route/);
});

test('only-changed follows local CJS helpers, dependencies and teardown with a separate ref argument', (t) => {
  const p = project(t);
  p.write('package.json','{"type":"commonjs"}');
  p.write(
    'playwright.config.cjs',
    `module.exports={projects:[{name:'prep',testMatch:'prep.js',teardown:'clean'},{name:'clean',testMatch:'clean.js'},{name:'main',dependencies:['prep']}]}`,
  );
  const spec = `const {test}=require('@playwright/test');test('a',()=>{})`;
  for (const name of ['prep.js', 'clean.js', 'other.spec.cjs']) {
    p.write(name, spec);
  }
  p.write('a.spec.cjs', `require('./dep.cjs');${spec}`);
  p.write('dep.cjs', `module.exports=1`);
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: p.cwd });
    assert.equal(r.status, 0, String(r.stderr));
  };
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.email=test@example.org', '-c', 'user.name=Test', 'commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  p.write('dep.cjs', `module.exports=2`);
  const r = p.run(['--only-changed', 'origin/main', '--project=main', '--reporter=json']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(
    read(r.stdout).results.map((x) => x.project.name),
    ['prep', 'main', 'clean'],
  );
});

test('testInfo identity, snapshot tokens, scoped test.use, and configured toPass', (t) => {
  const p = project(t);
  p.write(
    'playwright.config.cjs',
    `module.exports={expect:{toPass:{timeout:80}},snapshotPathTemplate:'shots/{testName}/{arg}{ext}'}`,
  );
  p.write(
    'a.spec.ts',
    `import {test as base,expect} from '@playwright/test';
const test=base.extend({x:1});test.describe('scope',()=>{test.use({x:2});test('here',async({x},i)=>{
  expect(x).toBe(2);expect(i.testId).toBeTruthy();expect(i.snapshotPath('dir','a.png')).toContain('shots/scope-here/dir/a.png');
  const start=Date.now();await expect(()=>{throw Error('no')}).toPass().catch(()=>{});expect(Date.now()-start).toBeLessThan(500);
})});test('outer',({x})=>expect(x).toBe(1))`,
  );
  const r = p.run(['--timeout=1500']);
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

test('setup diagnostics include unowned errors, and teardown still runs', (t) => {
  const p = project(t);
  p.write('a.spec.ts', `import {test} from '@playwright/test';test('a',()=>{})`);
  p.write('playwright.config.cjs', `module.exports={globalSetup:'./setup.ts',globalTeardown:'./teardown.ts'}`);
  p.write(
    'setup.ts',
    `export default async()=>{console.log('setting up');Promise.reject(Error('unowned problem'));await new Promise(r=>setImmediate(r));throw Error('setup failed')}`,
  );
  p.write('teardown.ts', `import {writeFileSync} from 'node:fs';export default ()=>writeFileSync('done','ok')`);
  const r = p.run([]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /setting up/);
  assert.match(r.stderr, /unowned problem/);
  assert.match(r.stderr, /setup failed/);
  assert.equal(p.read('done'), 'ok');
});

test('failed setup project still runs teardown under max failures', (t) => {
  const p = project(t);
  p.write(
    'playwright.config.cjs',
    `module.exports={projects:[{name:'seed',testMatch:'seed.ts',teardown:'remove'},{name:'main',dependencies:['seed']},{name:'remove',testMatch:'remove.ts'}]}`,
  );
  for (const name of ['seed', 'main.spec', 'remove']) {
    p.write(
      name + '.ts',
      `import {test} from '@playwright/test';test('${name}',()=>{if('${name}'!=='remove')throw Error('stop')})`,
    );
  }
  const r = p.run(['--project=main', '--reporter=json', '-x']);
  assert.equal(r.status, 1);
  assert.deepEqual(
    read(r.stdout).results.map((x) => x.title),
    ['seed', 'remove'],
  );
});

test('output retention is bounded without losing the next test and line retries keep the total', (t) => {
  const p = project(t);
  p.write(
    'a.spec.ts',
    `import {test} from '@playwright/test';test('volume',({},i)=>{if(!i.retry){process.stdout.write('z'.repeat(1100000));throw Error('retry')}});test('next',()=>console.log('next'))`,
  );
  const r = p.run(['--quiet', '--retries=1', '--reporter=line'], {
    PW_TEST_REPORTER: 'json',
    PLAYWRIGHT_JSON_OUTPUT_NAME: 'result.json',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[2\/2\] \(retries\).*retry #1/);
  assert.match(r.stdout, /\[3\/2\]/);
  const report = JSON.parse(p.read('result.json'));
  assert.deepEqual(report.suites[0].specs[0].tests[0].results[0].stdout, []);
  assert.deepEqual(report.suites[0].specs[1].tests[0].results[0].stdout, [{ text: 'next\n' }]);
});

test('unexpected passes have a terminal explanation without a fabricated exception', t => {
  const p = project(t);
  p.write('a.spec.ts', `import {test} from '@playwright/test';test.fail('unexpected',()=>{});`);
  const r = p.run(['--reporter=list']);
  assert.equal(r.status,1);
  assert.match(r.stdout,/\n    Expected to fail, but passed\.\n/);
  const json = p.run(['--reporter=json']);
  assert.equal(json.status,1);
  const [result] = read(json.stdout).results;
  assert.equal(result.status,'passed');
  assert.deepEqual(result.errors,[]);
  const xml = p.run(['--reporter=junit']);
  assert.equal(xml.status,1);
  assert.match(xml.stdout,/<testsuites [^>]*failures="1"[^>]*errors="0"/);
  assert.match(xml.stdout,/<failure [^>]*type="FAILURE">[\s\S]*Expected to fail, but passed\.[\s\S]*<\/failure>/);
});

test('stackless exceptions retain their names and colon-prefixed messages in JUnit and JSON', t => {
  const p = project(t);
  p.write('a.spec.ts', `import {test} from '@playwright/test';
    for (const kind of [Error, TypeError]) test(kind.name,()=>{
      const e=new kind('Database: unavailable');
      if (kind === Error) delete e.stack;
      else e.stack='';
      throw e;
    });`);
  const r = p.run(['--workers=1', '--reporter=junit,json'], { PLAYWRIGHT_JSON_OUTPUT_NAME: 'run.json' });
  assert.equal(r.status, 1);
  assert.deepEqual(r.stdout.match(/<error [^>]*>/g), [
    '<error message="Database: unavailable" type="Error">',
    '<error message="Database: unavailable" type="TypeError">',
  ]);
  assert.deepEqual(read(p.read('run.json')).results.map(a=>a.error), ['Error','TypeError'].map(name=>{
    const message = `${name}: Database: unavailable`;
    return { message, stack: message };
  }));
});

test('a custom exception name crosses the worker boundary as text', t => {
  const p = project(t);
  p.write('a.spec.ts', `import {test} from '@playwright/test';
    for (const [title,name] of [['custom',{toString:()=> 'DatabaseError'}],['array',[]],['empty','']])
      test.fail(title,()=>{throw Object.assign(Error('boom'),{name})});`);
  const r = p.run(['--workers=1','--reporter=json']);
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(read(r.stdout).results.map(a=>[a.status,a.error.message]),[
    ['failed','DatabaseError: boom'], ['failed',': boom'], ['failed','boom'],
  ]);
});

test('reporters preserve message lines that resemble stack frames', t => {
  const p = project(t);
  p.write('a.spec.ts', `import {test} from '@playwright/test';
    test('matcher',()=>{
      const error=Error('Mismatch\\n    at expect(x).toBe(y)');
      delete error.stack;
      throw error;
    });`);
  const r = p.run(['--reporter=junit,json'], { PLAYWRIGHT_JSON_OUTPUT_NAME: 'run.json' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /<failure message="Mismatch" type="expect.toBe">/);
  const message = 'Error: Mismatch\n    at expect(x).toBe(y)';
  assert.deepEqual(read(p.read('run.json')).results[0].error, { message, stack: message });
});

test('JUnit classifies a retry by the first reported error even if it ends in an unexpected pass', t => {
  const p = project(t);
  p.write('a.spec.ts', `import {test} from '@playwright/test';
    test.fail('x',async({},info)=>{if(!info.retry)await new Promise(()=>{})});`);
  const r = p.run(['--timeout=300','--retries=1','--reporter=junit']);
  assert.equal(r.status,1);
  assert.match(r.stdout,/<testsuites [^>]*failures="0"[^>]*errors="1"/);
  assert.match(r.stdout,/<error message="Test timeout of 300ms exceeded\." type="Error">[\s\S]*Expected to fail, but passed\.[\s\S]*<\/error>/);
});

test('an exit during afterAll reports the worker exit code on the active test', t => {
  const p = project(t);
  p.write('a.spec.js', `import {test} from '@playwright/test';
    test('finishing',()=>{});
    test.afterAll(()=>process.exit(0));`);
  const r = p.run(['--reporter=line','--workers=1']);
  assert.equal(r.status,1);
  assert.match(r.stdout,/\[1\/1\] a.spec.js:2:5 › finishing/);
  assert.match(r.stdout,/Error: worker process exited unexpectedly \(code=0, signal=null\)/);
  assert.match(r.stdout,/1 failed/);
});

test('the terminal summary accounts for fatal cleanup errors outside passing tests', t => {
  const p = project(t);
  p.write('a.spec.ts', `import {test as base} from '@playwright/test';
    const test=base.extend({worker:[async({},use)=>{
      await use(1);
      throw Error('worker release');
    },{scope:'worker'}]});
    test('pass',({worker})=>{});`);
  const r = p.run(['--reporter=list']);
  assert.equal(r.status,1);
  assert.match(r.stdout + r.stderr,/Error: worker release/);
  assert.match(r.stdout,/1 passed.*\n  1 error was not a part of any test, see above for details/);
});

test('worker teardown output is visible without attaching it to the final test', (t) => {
  const p = project(t);
  p.write(
    'a.spec.ts',
    `import {test as base} from '@playwright/test';const test=base.extend({worker:[async({},use)=>{await use(1);console.log('worker done')},{auto:true,scope:'worker'}]});test('one',()=>{});test('two',()=>{});`,
  );
  const r = p.run([], { PW_TEST_REPORTER: 'json', PLAYWRIGHT_JSON_OUTPUT_NAME: 'result.json' });
  assert.match(r.stdout, /worker done/);
  assert.deepEqual(
    read(p.read('result.json')).results.map((x) => x.stdout),
    [[], []],
  );
});

test('focused dependency can be selected on its own', (t) => {
  const p = project(t);
  p.write(
    'playwright.config.cjs',
    `module.exports={projects:[{name:'setup',testMatch:'setup.ts'},{name:'main',dependencies:['setup']}]}`,
  );
  p.write(
    'setup.ts',
    `import {test} from '@playwright/test';test('excluded',()=>{throw Error()});test.only('focus',()=>{})`,
  );
  p.write('a.spec.ts', `import {test} from '@playwright/test';test('main',()=>{})`);
  const r = p.run(['--reporter=json']);
  assert.deepEqual(
    read(r.stdout).results.map((x) => x.title),
    ['focus'],
  );
});
