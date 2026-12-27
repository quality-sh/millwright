const assert = require('node:assert/strict');
if (process.argv[2] === 'mw') {
  process.env.MILLWRIGHT_LAZY_PAINT = '1';
  require('../../../packages/millwright/src/patchLoader.js');
}
const { chromium, expect } = require('@playwright/test');
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.SHELL_PATH,
    args: process.argv[2] === 'mw' ? ['--enable-begin-frame-control','--run-all-compositor-stages-before-draw','--disable-threaded-animation'] : []
  });
  try {
    const p = await browser.newPage();
    await p.setContent('<button disabled hidden>Start</button>');
    const b = p.locator('button');
    await expect(b).toBeHidden();
    await expect(p.locator('aside')).toBeHidden();
    await p.evaluate(() => setTimeout(() => {
      const el = document.querySelector('button');
      el.hidden = false;
      el.disabled = false;
      el.textContent = 'Ready';
      document.body.append(document.createElement('span'));
    }, 380));
    await Promise.all([expect(b).toBeEnabled(),expect(b).toHaveText('Ready'),
      expect(b).toBeVisible(),expect(p.locator('span')).toHaveCount(1)]);
    await p.setContent('<button></button><button></button>');
    await assert.rejects(b.click({timeout:800}),/strict mode violation/);
    await assert.rejects(expect(b).toBeVisible({timeout:800}),/strict mode violation/);
    await expect(b).toHaveCount(2);
    await p.setContent('<button>Move</button>');
    await p.evaluate(() => {
      const el = document.querySelector('button');
      const anim = el.animate([{transform:'translateX(0)'},{transform:'translateX(300px)'}],
        {duration:350,fill:'forwards'});
      el.onclick = () => window.stateAtClick = anim.playState;
    });
    await b.click({timeout:2500});
    assert.equal(await p.evaluate(()=>window.stateAtClick),'finished');
    await p.setContent('<style>@keyframes show{from{visibility:hidden}to{visibility:visible}}button{animation:show 400ms steps(1,end) forwards}</style><button>Show</button>');
    await expect(b).toBeVisible({timeout:2000});
    await p.setContent('<button>Covered</button><div style="position:fixed;inset:0"></div>');
    await p.evaluate(()=>{
      document.querySelector('button').onclick = () => window.clicked = true;
      setTimeout(()=>document.querySelector('div').remove(),350);
    });
    await b.click({timeout:2500});
    assert.equal(await p.evaluate(()=>window.clicked),true);
    await p.setContent('<input readonly>');
    await p.evaluate(()=>setTimeout(()=>document.querySelector('input').readOnly=false,400));
    await p.locator('input').fill('ok');
    await expect(p.locator('input')).toHaveValue('ok');
    await p.setContent('<main></main>');
    const wait = expect(p.locator('footer')).toBeVisible({timeout:2200});
    await p.waitForTimeout(350);
    await p.goto('data:text/html,<footer>Done</footer>');
    await wait;
    await p.evaluate(()=> {
      window.framesAt = [];
      const start = performance.now();
      function tick() {
        const dt = performance.now()-start;
        window.framesAt.push(dt);
        if (dt<1500) requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    });
    await p.waitForTimeout(1650);
    const times = await p.evaluate(()=>window.framesAt);
    for (const low of [0,700]) {
      const vals = times.filter(t=>t>=low && t<low+450);
      const gaps = vals.slice(1).map((t,i)=>t-vals[i]).sort((a,b)=>a-b);
      console.log(process.argv[2],low, 'median rAF gap',gaps[Math.floor(gaps.length/2)], 'max',gaps.at(-1));
    }
    console.log('PASS',process.argv[2]);
  } finally { await browser.close(); }
})().catch(e=>{ console.error(e);process.exitCode=1; });
