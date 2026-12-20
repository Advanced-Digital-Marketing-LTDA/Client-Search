import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect } from './fixtures.js';
import { linkPath, waitForMail } from './mail.js';

/** A fresh address in the suite's own domain. */
export const email = (label: string) => `${label}-${randomUUID()}@e2e.clientsearch.example`;

/** Signs in, or signs up, by an emailed link and waits to leave the link page. */
export async function signInByLink(page: Page, address: string) {
  await page.goto('/signin');
  await page.locator('form', { hasText: 'With an email link' }).getByLabel('Email').fill(address);
  await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
  await expect(page.getByRole('status')).toContainText(`Check ${address} for a sign-in link`);
  await page.goto(linkPath(await waitForMail(address, 'Your ClientSearch sign-in link'), '/signin/link'));
  await page.getByRole('button', { name: 'Sign in to ClientSearch' }).click();
  await page.waitForURL(url => url.pathname !== '/signin/link');
}
