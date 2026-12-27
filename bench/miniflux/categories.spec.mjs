// Curated against the official Miniflux image; not upstream tests.
import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';

for (let i = 1; i <= Math.max(64, Number(process.env.PARALLEL)); i++) {
  test(`reader ${i} manages a category`, async ({ page }) => {
    const username = `reader${i}`;
    const password = `bench-${process.env.GITHUB_RUN_ID}-${i}`;
    const title = `news-${randomUUID()}`;
    const headers = { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
    await page.goto('/');
    if (process.env.CHECK_PACK === '1') expect(await page.evaluate(() => location.hostname)).toMatch(/^t.+\.localhost$/);
    await page.fill('#form-username', username);
    await page.fill('#form-password', password);
    await page.click('form[action="/login"] button[type=submit]');
    await page.waitForURL(/\/unread$/);
    await page.goto('/category/create');
    await page.fill('#form-title', title);
    await page.click('form[action="/category/save"] button[type=submit]');
    await page.waitForURL(/\/categories$/);
    await expect(page.locator('.category-item .item-title', { hasText: title })).toBeVisible();

    const api = Date.now();
    const list = await page.request.get('http://127.0.0.1:3000/v1/categories', { headers });
    expect(list.ok()).toBeTruthy();
    const category = (await list.json()).find(item => item.title === title);
    expect(category).toBeDefined();
    const url = `http://127.0.0.1:3000/v1/categories/${category.id}`;
    expect((await page.request.put(url, { headers, data: { title: `edited-${title}` } })).ok()).toBeTruthy();
    if (process.__meter) process.__meter.api += Date.now() - api;
    await page.reload();
    await expect(page.locator('.category-item .item-title', { hasText: `edited-${title}` })).toBeVisible();
    const del = Date.now();
    expect((await page.request.delete(url, { headers })).ok()).toBeTruthy();
    if (process.__meter) process.__meter.api += Date.now() - del;
    await page.goto('/logout');
    await expect(page.locator('#form-username')).toBeVisible();
  });
}
