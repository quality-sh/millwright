const { request } = require('@playwright/test');
const { readFileSync } = require('node:fs');

async function login() {
  const api = await request.newContext({ baseURL: process.env.RELAY, maxRedirects: 0 });
  try {
    const result = await api.post('/login', { data: { user: 'admin', password: readFileSync(0, 'utf8') } });
    if (result.status() !== 200) throw Error(`Login returned ${result.status()}`);
    await api.storageState({ path: 'auth.json' });
  } finally {
    await api.dispose();
  }
}
login();
