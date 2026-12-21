import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { hasEveryWord, holdsPhrase, holdsWord, plainText } from './text.js';

const escaped = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

describe('plainText', () => {
  it('reads Hacker News and Mastodon HTML as lines of text', () => {
    expect(plainText('<p>Looking for a <a href="https://x.test/">pool builder</a> in Austin.</p><p>Budget &#x2F; timeline: &quot;Q1&quot;</p>')).toBe('Looking for a pool builder in Austin.\nBudget / timeline: "Q1"');
    expect(plainText('SEEKING FREELANCER | Remote<p>We need a designer.<br>Paid&nbsp;well &amp; fast')).toBe('SEEKING FREELANCER | Remote\nWe need a designer.\nPaid well & fast');
    expect(plainText('a<br/>b<BR >c &apos;d&#39; &lt;e&gt;')).toBe("a\nb\nc 'd' <e>");
    expect(plainText('  <p>   </p>  spaced\t\tout  ')).toBe('spaced out');
  });

  it('drops markup cut off before its closing sign, so no part of a tag reads as text', () => {
    expect(plainText('Need a pool builder <a href="https://x.test/')).toBe('Need a pool builder');
    expect(plainText('<scr<script>ipt>alert(1)</script')).toBe('ipt>alert(1)');
    expect(plainText('a <b>bold</b> &lt;script&gt; <i')).toBe('a bold <script>');
  });

  it('keeps an entity it cannot read as it is', () => {
    expect(plainText('&bogus; &#99999999; &#x110000; &#128512; &#x10FFFF;')).toBe('&bogus; &#99999999; &#x110000; 😀 \u{10FFFF}');
  });

  it('gives back any text it was given escaped, with its spaces gathered', async () => {
    await fc.assert(
      fc.property(fc.string({ unit: 'binary' }), text => {
        const lines = text
          .split('\n')
          .map(line => line.replace(/\s+/g, ' ').trim())
          .filter(line => line !== '');
        expect(plainText(escaped(text))).toBe(lines.join('\n'));
      })
    );
  });

  it('leaves no tag behind', async () => {
    const tag = fc.constantFrom('<p>', '</p>', '<br>', '<a href="https://x.test/">', '</a>', '<span class="h-card">', '<strong>', '<a href="');
    await fc.assert(
      fc.property(fc.array(fc.oneof(tag, fc.stringMatching(/^[a-z ]{0,8}$/))), parts => {
        expect(plainText(parts.join(''))).not.toMatch(/[<>]/);
      })
    );
  });
});

describe('hasEveryWord', () => {
  it('matches every word of the phrase as a whole word, in any order and any case', () => {
    expect(hasEveryWord('Anyone know a good POOL builder near Austin?', 'need pool builder')).toBe(false);
    expect(hasEveryWord('We need a builder for our pool', 'need pool builder')).toBe(true);
    expect(hasEveryWord('Builders of pools', 'pool builder')).toBe(false);
    expect(hasEveryWord('Diseño web para café', 'CAFÉ diseño')).toBe(true);
    expect(hasEveryWord('', 'pool')).toBe(false);
    expect(hasEveryWord('Need a pool builder', '!!!')).toBe(false);
  });

  it('reads styled letters as plain ones, and ß as ss', () => {
    expect(hasEveryWord('𝗡𝗲𝗲𝗱 𝗮 𝗽𝗼𝗼𝗹 𝗯𝘂𝗶𝗹𝗱𝗲𝗿 ｎｏｗ', 'need a pool builder now')).toBe(true);
    expect(hasEveryWord('Gärtner gesucht, Hauptstraße 4', 'gärtner HAUPTSTRASSE')).toBe(true);
  });

  it('holds for any words, however the text orders, cases and pads them', async () => {
    const word = fc.stringMatching(/^[a-z0-9]{1,8}$/);
    await fc.assert(
      fc.property(fc.uniqueArray(word, { minLength: 1, maxLength: 5 }), fc.array(word, { maxLength: 5 }), (words, others) => {
        const text = [...others, ...words].reverse().map(each => each.toUpperCase()).join(' , ');
        expect(hasEveryWord(text, words.join(' '))).toBe(true);
        expect(hasEveryWord(text, `${words.join(' ')} zzzzzzzzz`)).toBe(false);
      })
    );
  });
});

describe('holdsPhrase', () => {
  it('finds the phrase as written, in any case and styled form', () => {
    expect(holdsPhrase('Pool builder — 𝗔𝗚𝗘𝗡𝗖𝗬 𝗢𝗡𝗟𝗬', 'agency only')).toBe(true);
    expect(holdsPhrase('Hauptstraße', 'STRASSE')).toBe(true);
    expect(holdsPhrase('only agency', 'agency only')).toBe(false);
  });
});

describe('holdsWord', () => {
  it('tells a phrase with a word from one of signs alone', () => {
    expect(holdsWord('!!! ?')).toBe(false);
    expect(holdsWord('')).toBe(false);
    expect(holdsWord('— a —')).toBe(true);
    expect(holdsWord('7')).toBe(true);
  });
});
