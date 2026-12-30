const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { mkdtempSync, copyFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, dirname } = require('node:path');
const assert = require('node:assert/strict');
const bin = process.env.MW_BIN;
const cwd = mkdtempSync(join(tmpdir(), 'mw-parity-'));
copyFileSync(join(__dirname,'parity.spec.cjs'),join(cwd,'parity.spec.cjs'));
const cli = join(dirname(require.resolve('@playwright/test/package.json')), 'cli.js');
async function start(name,args) {
  const child=spawn(join(bin,name),name==='mw-daemon'?[]:args,{stdio:['pipe','pipe','inherit']});
  child.stdin.end(name==='mw-daemon'?args.join('\n')+'\n':'');
  const lines=createInterface({input:child.stdout});
  const [line]=await Promise.race([once(lines,'line'),once(child,'exit')]);
  assert.equal(typeof line,'string');
  return [child,line];
}
async function verify(mode) {
  const reference = mode === 'stock';
  const [proxy,settings]=await start('mw-asset-proxy',['--asset-cache','--sut-origin=https://example.invalid']);
  const {server,pin}=JSON.parse(settings);
  let root,router;
  try {
    root=await chromium.launchServer({host:'127.0.0.1', ...(reference?{}:{ executablePath:join(bin,'mw-cdp-shim'),env:{...process.env, MW_REQUIRE_CBOR:'1',MW_PIPE_FORMAT:mode},proxy:{server},args:[`--ignore-certificate-errors-spki-list=${pin}`] })});
    let endpoint=root.wsEndpoint();
    if(!reference){
      [router,endpoint]=await start('mw-daemon',[endpoint.replace('localhost','127.0.0.1')]);
      const response=await fetch(new URL('/json',endpoint.replace('ws:','http:'))).catch(()=>null);
      assert(!response?.ok);
      await Promise.all(Array.from({length:6}, async () => {
        const browser = await chromium.connect(endpoint, {timeout:15000});
        try {
          const page = await browser.newPage();
          await page.setContent('<input>');
          await page.locator('input').focus();
          assert(await page.evaluate(() => document.activeElement.tagName === 'INPUT'));
        } finally {
          await browser.close();
        }
      }));
    }
    const env={...process.env,PW_TEST_CONNECT_WS_ENDPOINT:endpoint};
    if(reference)env.MW_REFERENCE='1';
    const runner=spawn(process.execPath,[cli,'test','--workers=1','--reporter=line',...(reference?['--update-snapshots']:[])],{cwd,env,stdio:'inherit'});
    assert.equal((await once(runner,'exit'))[0],0,mode);
    console.log(`${mode}: passed`);
  }finally{router?.kill();proxy.kill();await root?.close();}
}
(async()=>{for(const mode of ['stock','json','cbor'])await verify(mode)})().finally(()=>rmSync(cwd,{recursive:true,force:true}));
