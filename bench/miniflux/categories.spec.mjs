// Curated against the official Miniflux image; not upstream tests.
import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';

for (let i = 1; i <= 128; i++) {
  test(`reader ${i} manages a category`, async ({ page }) => {
    const username = `reader${i}`;
    const password = `bench-${process.env.GITHUB_RUN_ID}-${i}`;
    const title = `news-${randomUUID()}`;
    const headers = { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
    await page.goto('/');
    await page.fill('#form-username', username);
    await page.fill('#form-password', password);
    await page.click('form[action="/login"] button[type=submit]');
    await page.waitForURL('**/unread');
    await page.goto('/category/create');
    await page.fill('#form-title', title);
    await page.click('form[action="/category/save"] button[type=submit]');
    await page.waitForURL('**/categories');
    await expect(page.locator('.category-item .item-title', { hasText: title })).toBeVisible();

    const list = await page.request.get('/v1/categories', { headers });
    expect(list.ok()).toBeTruthy();
    const category = (await list.json()).find(item => item.title === title);
    expect(category).toBeDefined();
    const url = `/v1/categories/${category.id}`;
    const put = await page.request.put(url, { headers, data: { title: `edited-${title}` } });
    expect(put.ok(), `PUT HTTP ${put.status()}`).toBeTruthy();
    await page.reload();
    await expect(page.locator('.category-item .item-title', { hasText: `edited-${title}` })).toBeVisible();
    const del = await page.request.delete(url, { headers });
    expect(del.ok(), `DELETE HTTP ${del.status()}`).toBeTruthy();
    await page.goto('/logout');
    await expect(page.locator('#form-username')).toBeVisible();
  });
}
