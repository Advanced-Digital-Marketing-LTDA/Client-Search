import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { hotp, totpStep } from '../src/lib/server/auth/totp.js';
import { expect, test } from './fixtures.js';
import { acceptTerms, email, signInByLink } from './accounts.js';
import { linkPath, waitForMail } from './mail.js';

const PASSWORD = 'a long enough e2e password';

function decodeBase32(text: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...text].map(char => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map(byte => parseInt(byte, 2)));
}

/** Signs up with the shared password and waits for the answer, so the next navigation cannot cut off the form post. */
async function signUp(page: Page, address: string) {
  await page.goto('/');
  await page.getByRole('link', { name: 'Create your account' }).click();
  await page.getByLabel('Email').fill(address);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('status')).toContainText(`Check ${address} for a link to confirm your email`);
}

async function signOut(page: Page) {
  await page.goto('/app');
  await page.getByRole('button', { name: /^Sign out of / }).click();
  await expect(page).toHaveURL(/\/signin\?notice=signed_out$/);
}

test('a protected path written with escapes is guarded like the page it reaches', async ({ request }) => {
  const response = await request.get('/%73ettings/security', { maxRedirects: 0 });
  expect(response.status()).toBe(303);
  expect(response.headers().location).toBe(`/signin?${new URLSearchParams({ next: '/%73ettings/security' })}`);
});

test('a protected page sends a signed-out visitor to sign in, then back to it', async ({ page }) => {
  await page.goto('/settings/security');
  await expect(page).toHaveURL(/\/signin\?next=%2Fsettings%2Fsecurity$/);
  const address = email('next');
  await page.locator('form', { hasText: 'With an email link' }).getByLabel('Email').fill(address);
  await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
  await expect(page.getByRole('status')).toBeVisible();
  await page.goto(linkPath(await waitForMail(address, 'Your ClientSearch sign-in link'), '/signin/link'));
  await page.getByRole('button', { name: 'Sign in to ClientSearch' }).click();
  await expect(page).toHaveURL(/\/accept-terms\?next=%2Fapp$/);
  await acceptTerms(page);
  await expect(page).toHaveURL(/\/app$/);
});

test('sign up with a password, confirm the email, sign in and out', async ({ page }) => {
  const address = email('password');
  await signUp(page, address);
  await page.goto(linkPath(await waitForMail(address, 'Confirm your email for ClientSearch'), '/verify-email'));
  await page.getByLabel('The password you chose when you signed up').fill(PASSWORD);
  await page.getByRole('button', { name: 'Confirm my email' }).click();
  await expect(page.getByRole('status')).toHaveText('Your email is confirmed.');
  await page.getByRole('link', { name: 'Sign in' }).click();
  await page.locator('form', { hasText: 'With your password' }).getByLabel('Email').fill(address);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in with password' }).click();
  await expect(page).toHaveURL(/\/accept-terms\?next=%2Fapp$/);
  await page.getByRole('button', { name: 'Accept and continue' }).click();
  await expect(page).toHaveURL(/\/accept-terms\?next=%2Fapp$/);
  await acceptTerms(page);
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByRole('heading', { name: 'My workspace' })).toBeVisible();
  await page.getByRole('link', { name: 'Searches', exact: true }).click();
  await expect(page.getByText('No searches yet.')).toBeVisible();
  const cookie = (await page.context().cookies()).find(entry => entry.name === 'session');
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax' });
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Open ClientSearch' })).toBeVisible();
  await expect(page.getByRole('link', { name: /^(Create your account|Sign in)$/ })).toHaveCount(0);
  await page.getByRole('link', { name: 'Open ClientSearch' }).click();
  await expect(page).toHaveURL(/\/app$/);
  await signOut(page);
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open ClientSearch' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/signin$/);
  await page.goto('/app');
  await expect(page).toHaveURL(/\/signin\?next=%2Fapp$/);
});

test('opening the sign-out page leads home for good and signs nobody out, and the button still signs out after it', async ({ page }) => {
  const opened = async () => {
    const response = await page.request.get('/signout', { maxRedirects: 0 });
    return { status: response.status(), location: response.headers().location };
  };
  expect(await opened()).toEqual({ status: 308, location: '/' });
  await signInByLink(page, email('signout'), 'new account');
  expect(await opened()).toEqual({ status: 308, location: '/' });
  await page.goto('/signout');
  await expect(page).toHaveURL(url => url.pathname === '/');
  await signOut(page);
  await page.goto('/app');
  await expect(page).toHaveURL(/\/signin\?next=%2Fapp$/);
});

test.describe('wrong password', () => {
  test.use({ allowedStatuses: [400] });

  test('says the email and password don’t match and keeps the email', async ({ page }) => {
    const address = email('wrong');
    await page.goto('/signin');
    await page.locator('form', { hasText: 'With your password' }).getByLabel('Email').fill(address);
    await page.getByLabel('Password').fill('not the password at all');
    await page.getByRole('button', { name: 'Sign in with password' }).click();
    await expect(page.getByRole('alert')).toHaveText('That email and password don’t match an account.');
    await expect(page.locator('form', { hasText: 'With your password' }).getByLabel('Email')).toHaveValue(address);
  });

  test('confirming an email needs the password chosen at sign-up', async ({ page }) => {
    const address = email('confirm');
    await signUp(page, address);
    await page.goto(linkPath(await waitForMail(address, 'Confirm your email for ClientSearch'), '/verify-email'));
    await page.getByLabel('The password you chose when you signed up').fill('not the sign-up password');
    await page.getByRole('button', { name: 'Confirm my email' }).click();
    await expect(page.getByRole('alert')).toHaveText(/^That is not the password this account was created with\./);
    await page.getByLabel('The password you chose when you signed up').fill(PASSWORD);
    await page.getByRole('button', { name: 'Confirm my email' }).click();
    await expect(page.getByRole('status')).toHaveText('Your email is confirmed.');
  });
});

test.describe('rate limits', () => {
  test.use({ allowedStatuses: [400, 429] });

  test('after 30 password attempts from one address, the next is refused with the wait', async ({ page, request, baseURL }) => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const response = await request.post('/signin?/password', { form: { email: email('flood'), password: 'not the password at all' }, headers: { origin: baseURL! } });
      expect(response.status()).toBe(400);
    }
    await page.goto('/signin');
    await page.locator('form', { hasText: 'With your password' }).getByLabel('Email').fill(email('flood'));
    await page.getByLabel('Password').fill('not the password at all');
    const [response] = await Promise.all([page.waitForResponse(response => response.request().method() === 'POST'), page.getByRole('button', { name: 'Sign in with password' }).click()]);
    expect(response.status()).toBe(429);
    expect(Number(response.headers()['retry-after'])).toBeGreaterThan(800);
    await expect(page.getByRole('alert')).toHaveText('Too many attempts. Try again in 15 minutes.');
  });

  for (const { name, path, form, button } of [
    { name: 'password reset', path: '/reset-password', form: (address: string) => ({ email: address }), button: 'Email me a reset link' },
    { name: 'sign-up', path: '/signup', form: (address: string) => ({ email: address, password: PASSWORD }), button: 'Create account' }
  ]) {
    test(`after 5 emails to one address, the ${name} page says to wait`, async ({ page, request, baseURL }) => {
      const address = email('flood');
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect((await request.post(path, { form: form(address), headers: { origin: baseURL! } })).status()).toBe(200);
      }
      await page.goto(path);
      await page.getByLabel('Email').fill(address);
      if (name === 'sign-up') await page.getByLabel('Password').fill(PASSWORD);
      await page.getByRole('button', { name: button }).click();
      await expect(page.getByRole('alert')).toHaveText('Too many attempts. Try again in 15 minutes.');
      await expect(page.getByLabel('Email')).toHaveValue(address);
    });
  }
});

test('sign in by email link creates the account, and the next sign-in does not ask for the terms again', async ({ page }) => {
  const address = email('link');
  await signInByLink(page, address, 'new account');
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByRole('heading', { name: 'My workspace' })).toBeVisible();
  await signOut(page);
  const visited: string[] = [];
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) visited.push(new URL(frame.url()).pathname);
  });
  await signInByLink(page, address, 'returning');
  await expect(page).toHaveURL(/\/app$/);
  expect(visited).toContain('/app');
  expect(visited).not.toContain('/accept-terms');
});

test('reset a forgotten password and sign in with the new one', async ({ page }) => {
  const address = email('reset');
  await signInByLink(page, address, 'new account');
  await signOut(page);
  await page.getByRole('link', { name: 'Forgot your password?' }).click();
  await expect(page).toHaveURL(/\/reset-password$/);
  await page.getByLabel('Email').fill(address);
  await page.getByRole('button', { name: 'Email me a reset link' }).click();
  await expect(page.getByRole('status')).toContainText(`If ${address} has an account`);
  await page.goto(linkPath(await waitForMail(address, 'Reset your ClientSearch password'), '/reset-password/new'));
  await page.getByLabel('New password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Save new password' }).click();
  await expect(page).toHaveURL(/\/signin\?notice=reset$/);
  await page.locator('form', { hasText: 'With your password' }).getByLabel('Email').fill(address);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in with password' }).click();
  await expect(page).toHaveURL(/\/app$/);
});

test('turn on an authenticator app, then sign in with a code and with a recovery code', async ({ page }) => {
  const address = email('totp');
  await signInByLink(page, address, 'new account');
  await page.goto('/settings/security');
  await page.getByRole('button', { name: 'Set up authenticator app' }).click();
  await expect(page.getByRole('img', { name: 'QR code for your authenticator app' })).toBeVisible();
  const key = decodeBase32((await page.getByTestId('totp-secret').textContent()) ?? '');
  await page.getByLabel('6-digit code').fill(hotp(key, totpStep(new Date())));
  await page.getByRole('button', { name: 'Turn on authenticator app' }).click();
  await expect(page.getByText('On. Sign-in asks for a code from your app.')).toBeVisible();
  const codes = await page.getByRole('list', { name: 'Recovery codes' }).locator('code').allTextContents();
  expect(codes).toHaveLength(10);

  await signOut(page);
  await signInByLink(page, address, 'returning');
  await expect(page).toHaveURL(/\/signin\/two-factor\?next=%2Fapp$/);
  // The next code, taken a step early: the one above works once, and one a step old can run out while it is sent.
  await page.getByLabel('6-digit code').fill(hotp(key, totpStep(new Date()) + 1));
  await page.getByRole('button', { name: 'Confirm code' }).click();
  await expect(page).toHaveURL(/\/app$/);

  await signOut(page);
  await signInByLink(page, address, 'returning');
  await page.getByText('Use a recovery code').click();
  await page.getByLabel('Recovery code').fill(codes[0] ?? '');
  await page.getByRole('button', { name: 'Use recovery code' }).click();
  await expect(page).toHaveURL(/\/app$/);
  await page.goto('/settings/security');
  await expect(page.getByText('9 unused codes.')).toBeVisible();
});

/** Gives the browser a platform passkey that answers prompts by itself. */
async function addVirtualPasskey(page: Page) {
  const client = await page.context().newCDPSession(page);
  await client.send('WebAuthn.enable');
  await client.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true }
  });
}

test('add a passkey, then sign in with it as the second factor', async ({ page }) => {
  await addVirtualPasskey(page);
  const address = email('passkey');
  await signInByLink(page, address, 'new account');
  await page.goto('/settings/security');
  await page.getByLabel('Name for the new passkey').fill('Test laptop');
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await expect(page.getByRole('button', { name: 'Remove passkey Test laptop' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Recovery codes' }).locator('code')).toHaveCount(10);

  await signOut(page);
  await signInByLink(page, address, 'returning');
  await expect(page).toHaveURL(/\/signin\/two-factor/);
  await page.getByRole('button', { name: 'Use my passkey' }).click();
  await expect(page).toHaveURL(/\/app$/);
});

/** Records an incident in the admin register, then records the decision not to report it. */
async function recordAndUpdateIncident(page: Page) {
  const summary = `E2E incident ${randomUUID()}`;
  await page.goto('/admin/incidents');
  await page.getByLabel('When it was discovered').fill('2026-12-01T09:00');
  await page.getByLabel('What happened').fill(summary);
  await page.getByLabel('Personal data affected').fill('Account emails');
  await page.getByLabel('Risks to the people affected').fill('Phishing');
  await page.getByLabel('Measures taken to stop it and limit harm').fill('Access closed');
  await page.getByRole('button', { name: 'Record incident' }).click();
  await expect(page).toHaveURL(/\/admin\/incidents\/[0-9a-f-]{36}$/);
  await expect(page.getByText('ANPD notice due by 2026-12-04; full report due 20 business days after the notice is sent')).toBeVisible();
  await page.getByLabel('Report to the ANPD').selectOption('no_report');
  await page.getByLabel('Why it is or is not reported to the ANPD').fill('No data was readable');
  await page.getByRole('button', { name: 'Save incident' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved.');
  await page.getByRole('link', { name: 'All incidents' }).click();
  await expect(page.getByRole('row', { name: new RegExp(summary) })).toContainText('Not reported');
}

/** Opens the server settings from the list of finds and checks how they say this self-hosted server, without an Android app, and its worker are set. */
async function readServerSettings(page: Page) {
  await page.goto('/app');
  await page.getByRole('link', { name: 'Server settings' }).click();
  await expect(page.getByRole('region', { name: 'Web server' }).getByRole('row')).toHaveText([/^For/, /^Android app.*OffANDROID_CERT_SHA256 MissingANDROID_APP_URL Missing$/]);
  await expect(page.getByRole('region', { name: /^Worker, as it started/ })).toContainText('No setting is missing or wrong here.');
}

// The suite has one admin account, so this test runs in one browser project only and leaves the account as it found it.
test('an admin must add a second factor, can add a passkey as the first, and then uses the app, the incident register and the server settings', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'the suite has one shared admin account');
  const admin = process.env.E2E_ADMIN_EMAIL;
  if (!admin) throw new Error('Set E2E_ADMIN_EMAIL to an address in the app’s ADMIN_EMAILS');
  await addVirtualPasskey(page);
  await signInByLink(page, admin, 'if asked');
  await expect(page).toHaveURL(/\/settings\/security\?required=1$/);
  await expect(page.getByRole('alert')).toHaveText('Admins must use two-factor sign-in. Add an authenticator app or a passkey to continue.');
  await page.getByLabel('Name for the new passkey').fill('Admin key');
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await expect(page.getByRole('button', { name: 'Remove passkey Admin key' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Recovery codes' }).locator('code')).toHaveCount(10);
  await page.goto('/app');
  await expect(page).toHaveURL(/\/app$/);
  await recordAndUpdateIncident(page);
  await readServerSettings(page);
  await page.goto('/settings/security');
  await page.getByRole('button', { name: 'Remove passkey Admin key' }).click();
  await expect(page.getByRole('button', { name: 'Remove passkey Admin key' })).toHaveCount(0);
});
