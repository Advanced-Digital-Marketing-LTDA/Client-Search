import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { accountExistsMessage, escapeHtml, linkTo, resetPasswordMessage, signInLinkMessage, verifyEmailMessage } from './messages.js';

const unescape = (html: string) => html.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

describe('escapeHtml', () => {
  it('escapes the five characters that can end text or an attribute', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });

  it('leaves no markup characters and loses nothing', async () => {
    await fc.assert(
      fc.property(fc.string(), text => {
        const html = escapeHtml(text);
        expect(html).not.toMatch(/[<>"']/);
        expect(unescape(html)).toBe(text);
      })
    );
  });
});

describe('link emails', () => {
  const link = linkTo('https://app.clientsearch.example', '/signin/link', 'tok&en');
  const ignore = "If you didn't ask for this, you can ignore this email.";

  it('puts the token in the link as a query value', () => {
    expect(link).toBe('https://app.clientsearch.example/signin/link?token=tok%26en');
  });

  it.each([
    [verifyEmailMessage, 'Confirm your email for ClientSearch', 'Confirm this email address to finish creating your ClientSearch account.', 'Confirm email', '24 hours'],
    [signInLinkMessage, 'Your ClientSearch sign-in link', 'Use this link to sign in to ClientSearch. If you have no account yet, it creates one.', 'Sign in', '15 minutes'],
    [resetPasswordMessage, 'Reset your ClientSearch password', 'Use this link to choose a new ClientSearch password. Every device signed in to your account will be signed out.', 'Choose a new password', '30 minutes']
  ])('%o writes the same message as text and as escaped HTML', (message, subject, lead, action, expiry) => {
    const tricky = `${link}&x="1"`;
    expect(message('person@clientsearch.example', tricky)).toEqual({
      to: 'person@clientsearch.example',
      subject,
      text: `${lead}\n\n${action}: ${tricky}\n\nThe link works once and expires in ${expiry}.\n\n${ignore}\n`,
      html: `<p>${escapeHtml(lead)}</p><p><a href="${escapeHtml(tricky)}">${escapeHtml(action)}</a></p><p>The link works once and expires in ${expiry}.</p><p>${escapeHtml(ignore)}</p>`
    });
  });

  it('tells an existing account to sign in instead', () => {
    const signIn = 'https://app.clientsearch.example/signin?a="b"';
    expect(accountExistsMessage('person@clientsearch.example', signIn)).toEqual({
      to: 'person@clientsearch.example',
      subject: 'You already have a ClientSearch account',
      text: `Someone tried to create a ClientSearch account with this email, which already has one.\n\nSign in: ${signIn}\n\nIf you forgot your password, use "Forgot your password?" on that page. ${ignore}\n`,
      html: `<p>Someone tried to create a ClientSearch account with this email, which already has one.</p><p><a href="${escapeHtml(signIn)}">Sign in</a></p><p>If you forgot your password, use "Forgot your password?" on that page. ${escapeHtml(ignore)}</p>`
    });
  });
});
