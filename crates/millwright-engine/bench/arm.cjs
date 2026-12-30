const { chromium, request } = require('playwright');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { join } = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { TARGET_URL, MW_BIN, MW_RESULT, ARM, W, ADMIN_PASSWORD } = process.env;
const children = [];
async function start(name, args) {
  const child = spawn(join(MW_BIN,name),name==='mw-daemon'?[]:args,{stdio:['pipe','pipe','inherit']});
  child.stdin.end(name==='mw-daemon'?args.join('\n')+'\n':'');
  children.push(child);
  const [line] = await Promise.race([once(createInterface({input:child.stdout}),'line'),once(child,'exit')]);
  assert.equal(typeof line,'string');
  return line;
}
async function main() {
  assert.equal(require('playwright/package.json').version,'1.62.1');
  const api = await request.newContext({baseURL:TARGET_URL});
  const login = await api.post('/login',{data:{user:'admin',password:ADMIN_PASSWORD}});
  assert.equal(login.status(),200);
  await api.storageState({path:'auth.json'});
  await api.dispose();
  const env = {...process.env};
  delete env.ADMIN_PASSWORD;
  let root, proxy;
  try {
    if (ARM==='engine') {
      const settings = JSON.parse(await start('mw-asset-proxy',['--asset-cache',`--sut-origin=${TARGET_URL}`]));
      proxy = settings.server;
      env.NODE_COMPILE_CACHE = join(process.cwd(),'.compile-cache');
      root = await chromium.launchServer({host:'127.0.0.1', executablePath:join(MW_BIN,'mw-cdp-shim'),
        proxy:{server:proxy},args:[`--ignore-certificate-errors-spki-list=${settings.pin}`],env:{...env,MW_REQUIRE_CBOR:'1',MW_PIPE_FORMAT:'cbor'}});
      env.PW_TEST_CONNECT_WS_ENDPOINT = await start('mw-daemon',[root.wsEndpoint().replace('localhost','127.0.0.1')]);
    }
    const args = ['node_modules/@playwright/test/cli.js','test','datasourceConfigPage.spec.ts','--grep','invalid credentials should return an error',`--workers=${W}`,`--repeat-each=${W}`,'--retries=0',`--reporter=${join(__dirname,'reporter.cjs')}`];
    const runner = spawn(process.execPath,args,{env,stdio:'inherit'});
    const [code] = await once(runner,'exit');
    if (proxy) {
      const stats = await (await fetch(`${proxy}/__mw/stats`)).json();
      fs.writeFileSync(`${MW_RESULT}.stats`,JSON.stringify(stats));
    }
    assert.equal(code,0);
  } finally {
    await root?.close();
    for (const child of children) child.kill();
    fs.rmSync('auth.json',{force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
