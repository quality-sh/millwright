// Trusted, independent probe bodies. No user specs are loaded by the probe.
const assert = require('node:assert/strict');

async function layout(page, rounds) {
  const width = await page.evaluate(n => {
    const container = document.createElement('div');
    document.body.append(container);
    for (let i=0; i<300; i++) container.append(document.createElement('span'), 'hello ');
    for (let i=0; i<n; i++) {
      container.style.width = `${200+i%30}px`;
      void container.offsetHeight;
    }
    return container.offsetWidth;
  }, rounds);
  assert.equal(width, 200+(rounds-1)%30);
}

async function api(request, delay) {
  const response = await request.get(`/${delay}`);
  assert.equal(response.status(), 200);
  assert.equal(await response.text(), 'ok');
}

module.exports = test => {
  test('compute', async ({page}) => {
    const result = await page.evaluate(() => {
      let x = 1;
      for (let i=0; i<18000000; i++) x = Math.sqrt(x+i);
      return x;
    });
    assert.ok(result > 4200 && result < 4300);
  });
  test('layout', async ({page}) => layout(page, 150));
  test('relayout', async ({page}) => layout(page, 210));
  test('short', async ({request}) => api(request, 70));
  test('medium', async ({request}) => api(request, 110));
  test('long', async ({request}) => api(request, 150));
};
