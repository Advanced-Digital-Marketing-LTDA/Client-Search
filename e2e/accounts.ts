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

/**
 * Whether a sign-in meets the terms page: a new account must be asked to accept the terms, and a returning one must not
 * be asked again. The admin account outlives one run of the suite, so only its test accepts the terms if asked.
 */
export type TermsOnSignIn = 'new account' | 'returning' | 'if asked';

/** Signs in, or signs up, by an emailed link, checks the terms page against `terms`, and waits to leave both pages. */
export async function signInByLink(page: Page, address: string, terms: TermsOnSignIn) {
  await page.goto('/signin');
  await page.locator('form', { hasText: 'With an email link' }).getByLabel('Email').fill(address);
  await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
  await expect(page.getByRole('status')).toContainText(`Check ${address} for a sign-in link`);
  await page.goto(linkPath(await waitForMail(address, 'Your ClientSearch sign-in link'), '/signin/link'));
  await page.getByRole('button', { name: 'Sign in to ClientSearch' }).click();
  await page.waitForURL(url => url.pathname !== '/signin/link');
  const askedForTerms = new URL(page.url()).pathname === '/accept-terms';
  if (terms !== 'if asked') expect(askedForTerms, `a ${terms} sign-in ${terms === 'new account' ? 'is' : 'is not'} asked to accept the terms`).toBe(terms === 'new account');
  if (askedForTerms) await acceptTerms(page);
}
