import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect } from './fixtures.js';
import { linkPath, waitForMail } from './mail.js';

/** A fresh address in the suite's own domain. */
export const email = (label: string) => `${label}-${randomUUID()}@e2e.clientsearch.example`;

/** Accepts the current terms on the page a user is sent to before using the app, and waits to leave it. */
export async function acceptTerms(page: Page) {
  await page.getByRole('checkbox', { name: 'I am 18 or older.' }).check();
  await page.getByRole('checkbox', { name: /^I accept the Terms of Service and I have read the Privacy Policy/ }).check();
  await page.getByRole('button', { name: 'Accept and continue' }).click();
  await page.waitForURL(url => url.pathname !== '/accept-terms');
}

/** Signs in, or signs up, by an emailed link, accepts the terms if this account has not yet, and waits to leave both pages. */
export async function signInByLink(page: Page, address: string) {
  await page.goto('/signin');
  await page.locator('form', { hasText: 'With an email link' }).getByLabel('Email').fill(address);
  await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
  await expect(page.getByRole('status')).toContainText(`Check ${address} for a sign-in link`);
  await page.goto(linkPath(await waitForMail(address, 'Your ClientSearch sign-in link'), '/signin/link'));
  await page.getByRole('button', { name: 'Sign in to ClientSearch' }).click();
  await page.waitForURL(url => url.pathname !== '/signin/link');
  if (new URL(page.url()).pathname === '/accept-terms') await acceptTerms(page);
}
