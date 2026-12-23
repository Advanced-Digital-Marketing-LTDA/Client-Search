import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect } from './fixtures.js';

export async function saveKey(page: Page, provider: string) {
  await page.getByLabel(`${provider} API key`, { exact: true }).fill(`key-${randomUUID()}`);
  await page.getByRole('button', { name: `Save ${provider} key` }).click();
  await expect(page.getByRole('status')).toHaveText(`Saved the ${provider} key.`);
}
