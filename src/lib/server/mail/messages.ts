import { EMAIL_TOKEN_LIFETIME_MS, type EmailTokenPurpose } from '../auth/email-tokens.js';
import type { Mail } from './mailer.js';

/** Escapes text for HTML element content and quoted attributes. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** A link to a page of the app carrying a single-use token. */
export function linkTo(origin: string, path: string, token: string): string {
  const url = new URL(path, origin);
  url.searchParams.set('token', token);
  return url.href;
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** A link lifetime in words: whole hours in hours, anything else in minutes. */
export function lifetimeText(ms: number): string {
  if (!Number.isInteger(ms / MINUTE) || ms <= 0) throw new Error(`A link lifetime must be a whole number of minutes, not ${ms} ms`);
  const [count, unit] = ms % HOUR === 0 ? [ms / HOUR, 'hour'] : [ms / MINUTE, 'minute'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

function linkEmail(to: string, subject: string, lead: string, action: string, link: string, purpose: EmailTokenPurpose, footer: string): Mail {
  const expiry = lifetimeText(EMAIL_TOKEN_LIFETIME_MS[purpose]);
  return {
    to,
    subject,
    text: `${lead}\n\n${action}: ${link}\n\nThe link works once and expires in ${expiry}.\n\n${footer}\n`,
    html: `<p>${escapeHtml(lead)}</p><p><a href="${escapeHtml(link)}">${escapeHtml(action)}</a></p><p>The link works once and expires in ${escapeHtml(expiry)}.</p><p>${escapeHtml(footer)}</p>`
  };
}

const IGNORE = "If you didn't ask for this, you can ignore this email.";

export function verifyEmailMessage(to: string, link: string): Mail {
  return linkEmail(to, 'Confirm your email for ClientSearch', 'Confirm this email address to finish creating your ClientSearch account.', 'Confirm email', link, 'verify_email', IGNORE);
}

export function signInLinkMessage(to: string, link: string): Mail {
  return linkEmail(to, 'Your ClientSearch sign-in link', 'Use this link to sign in to ClientSearch. If you have no account yet, it creates one.', 'Sign in', link, 'sign_in', IGNORE);
}

export function resetPasswordMessage(to: string, link: string): Mail {
  return linkEmail(to, 'Reset your ClientSearch password', 'Use this link to choose a new ClientSearch password. Every device signed in to your account will be signed out.', 'Choose a new password', link, 'reset_password', IGNORE);
}

/** Sent instead of a confirmation when someone signs up with an email that already has an account, so the form never reveals which emails do. */
export function accountExistsMessage(to: string, signInLink: string): Mail {
  return {
    to,
    subject: 'You already have a ClientSearch account',
    text: `Someone tried to create a ClientSearch account with this email, which already has one.\n\nSign in: ${signInLink}\n\nIf you forgot your password, use "Forgot your password?" on that page. ${IGNORE}\n`,
    html: `<p>Someone tried to create a ClientSearch account with this email, which already has one.</p><p><a href="${escapeHtml(signInLink)}">Sign in</a></p><p>If you forgot your password, use "Forgot your password?" on that page. ${escapeHtml(IGNORE)}</p>`
  };
}

export function changeEmailMessage(to: string, link: string): Mail {
  return linkEmail(to, 'Confirm your new email for ClientSearch', 'Confirm this address to make it the email of your ClientSearch account.', 'Confirm new email', link, 'change_email', IGNORE);
}

/** Sent instead of a change link when the new address already has an account, so the form never reveals which emails do. */
export function emailInUseMessage(to: string): Mail {
  const lead = 'Someone asked to move a ClientSearch account to this email, which already has an account of its own, so nothing was changed.';
  return { to, subject: 'This email already has a ClientSearch account', text: `${lead}\n\n${IGNORE}\n`, html: `<p>${escapeHtml(lead)}</p><p>${escapeHtml(IGNORE)}</p>` };
}

/** Tells the old address that the account moved, so a change its owner didn't make is noticed. */
export function emailChangedMessage(to: string, newEmail: string): Mail {
  const lead = `The email of your ClientSearch account was changed to ${newEmail}, and every device was signed out.`;
  const footer = `If you didn't make this change, write to the privacy contact on the ClientSearch privacy page right away.`;
  return { to, subject: 'Your ClientSearch email was changed', text: `${lead}\n\n${footer}\n`, html: `<p>${escapeHtml(lead)}</p><p>${escapeHtml(footer)}</p>` };
}
