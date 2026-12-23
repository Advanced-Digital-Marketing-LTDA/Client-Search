import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { accountExistsMessage, changeEmailMessage, emailChangedMessage, emailInUseMessage, escapeHtml, lifetimeText, linkTo, resetPasswordMessage, signInLinkMessage, verifyEmailMessage } from './messages.js';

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
    [resetPasswordMessage, 'Reset your ClientSearch password', 'Use this link to choose a new ClientSearch password. Every device signed in to your account will be signed out.', 'Choose a new password', '30 minutes'],
    [changeEmailMessage, 'Confirm your new email for ClientSearch', 'Confirm this address to make it the email of your ClientSearch account.', 'Confirm new email', '1 hour']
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

  it('tells an address that already has an account that nothing changed, with no link', () => {
    const lead = 'Someone asked to move a ClientSearch account to this email, which already has an account of its own, so nothing was changed.';
    expect(emailInUseMessage('person@clientsearch.example')).toEqual({
      to: 'person@clientsearch.example',
      subject: 'This email already has a ClientSearch account',
      text: `${lead}\n\n${ignore}\n`,
      html: `<p>${escapeHtml(lead)}</p><p>${escapeHtml(ignore)}</p>`
    });
  });

  it('tells the old address where the account moved, escaping the new address in HTML', () => {
    const lead = 'The email of your ClientSearch account was changed to a"b@clientsearch.example, and every device was signed out.';
    const footer = "If you didn't make this change, write to the privacy contact on the ClientSearch privacy page right away.";
    expect(emailChangedMessage('old@clientsearch.example', 'a"b@clientsearch.example')).toEqual({
      to: 'old@clientsearch.example',
      subject: 'Your ClientSearch email was changed',
      text: `${lead}\n\n${footer}\n`,
      html: `<p>${escapeHtml(lead)}</p><p>${escapeHtml(footer)}</p>`
    });
  });
});

describe('lifetimeText', () => {
  it('names a whole number of hours in hours and anything else in minutes', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 720 }), hours => {
        expect(lifetimeText(hours * 60 * 60 * 1000)).toBe(hours === 1 ? '1 hour' : `${hours} hours`);
      })
    );
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }).filter(minutes => minutes % 60 !== 0),
        minutes => {
          expect(lifetimeText(minutes * 60 * 1000)).toBe(minutes === 1 ? '1 minute' : `${minutes} minutes`);
        }
      )
    );
  });

  it('refuses a lifetime that is not a whole number of minutes', () => {
    expect(() => lifetimeText(90_500)).toThrow('A link lifetime must be a whole number of minutes, not 90500 ms');
    expect(() => lifetimeText(0)).toThrow('A link lifetime must be a whole number of minutes, not 0 ms');
  });
});
