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

function linkEmail(to: string, subject: string, lead: string, action: string, link: string, expiry: string, footer: string): Mail {
  return {
    to,
    subject,
    text: `${lead}\n\n${action}: ${link}\n\nThe link works once and expires in ${expiry}.\n\n${footer}\n`,
    html: `<p>${escapeHtml(lead)}</p><p><a href="${escapeHtml(link)}">${escapeHtml(action)}</a></p><p>The link works once and expires in ${escapeHtml(expiry)}.</p><p>${escapeHtml(footer)}</p>`
  };
}

const IGNORE = "If you didn't ask for this, you can ignore this email.";

export function verifyEmailMessage(to: string, link: string): Mail {
  return linkEmail(to, 'Confirm your email for ClientSearch', 'Confirm this email address to finish creating your ClientSearch account.', 'Confirm email', link, '24 hours', IGNORE);
}

export function signInLinkMessage(to: string, link: string): Mail {
  return linkEmail(to, 'Your ClientSearch sign-in link', 'Use this link to sign in to ClientSearch. If you have no account yet, it creates one.', 'Sign in', link, '15 minutes', IGNORE);
}

export function resetPasswordMessage(to: string, link: string): Mail {
  return linkEmail(to, 'Reset your ClientSearch password', 'Use this link to choose a new ClientSearch password. Every device signed in to your account will be signed out.', 'Choose a new password', link, '30 minutes', IGNORE);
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
