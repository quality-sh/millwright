import assert from 'node:assert/strict';

const heavy = process.env.WORKLOAD === 'heavy';

const html = `<!doctype html><html><head><meta charset=utf-8></head><body>
<h1>Invoices</h1>
<label>Invoice amount<input id="amount" type="number"></label>
<button id="save">Save</button>
<div id="status" role="status">Ready</div>
<ul id="list"></ul>
<script>
const list = document.querySelector('#list');
for (let i = 0; i < ${heavy ? 6000 : 200}; i++) {
  const li = document.createElement('li');
  li.textContent = 'Invoice ' + i;
  list.append(li);
}
document.querySelector('#save').onclick = () => {
  const value = document.getElementById('amount').value;
  ${heavy ? "for (const li of list.children) { li.style.color = li.textContent.includes(value) ? 'red' : 'black'; } void list.offsetHeight;" : ''}
  setTimeout(() => {
    localStorage.setItem('saved', value);
    document.cookie = 'invoice=' + value + '; path=/';
    document.querySelector('#status').textContent = 'Saved ' + value;
  }, 150);
};
</script></body></html>`;

export async function scenario(page, i) {
  await page.route('http://local-benchmark.test/**', r => r.fulfill({ contentType: 'text/html', body: html }));
  await page.goto('http://local-benchmark.test/fixture');
  assert.equal(await page.evaluate(() => localStorage.getItem('saved')), null, 'context leaked localStorage');
  assert.equal(await page.evaluate(() => document.cookie), '', 'context leaked cookie');
  await page.getByLabel('Invoice amount').fill(String(i + 100));
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByText('Saved ' + (i + 100), { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('saved')), String(i + 100));
  assert.ok((await page.evaluate(() => document.cookie)).includes('invoice=' + (i + 100)));
}
