import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { forClaude, withoutContacts } from './strip.js';

describe('forClaude', () => {
  it.each([
    ['Email john.smith+pools@gmail.com today', 'Email [email] today'],
    ['write to ana(at)studio.com.br or ana [at] studio [dot] com', 'write to [email] or [email]'],
    ['reach me: joe at gmail dot com', 'reach me: [email]'],
    ['ｊｏｅ＠ｇｍａｉｌ．ｃｏｍ', '[email]'],
    ['jo\u200be@gm\u200bail.com', '[email]'],
    ['joe@www.com, ana@instagram.com/ana9 or https://joe@pools.example/joe', '[email], [email] or [link]'],
    ['DM @deck_guy or u/deck-guy, see https://x.com/deck_guy/status/1 and instagram.com/deckguy', 'DM [username] or [username], see [link] and [link]'],
    ['IG: deckguy99', 'IG: [username]'],
    ['Call (512) 555-0147 now', 'Call [phone] now'],
    ['512.555.0147, 512-555-0147, +1 512 555 0147, 5125550147', '[phone], [phone], [phone], [phone]'],
    ['Zap (11) 98765-4321 ou 98765-4321', 'Zap [phone] ou [phone]'],
    ['Zap (19) 9 9876-5432 ou 19 9 9876-5432', 'Zap [phone] ou [phone]'],
    ['020 7946 0958 / 07700 900123 / 06 12 34 56 78', '[phone] / [phone] / [phone]'],
    ['555-0147 after 5', '[phone] after 5'],
    ['Call 5125551000, 8005550000, 800-250-1000 or (800) 500-2000', 'Call [phone], [phone], [phone] or [phone]'],
    ['Budget $ 512.555.0147, R$ 2.500 512-555-0147', 'Budget $ [phone], R$ 2.500 [phone]'],
    ['Fone 850 1234 5678', 'Fone [phone]'],
    ['Budget $500 800-250-1000', 'Budget $[phone]'],
    ['Start 2026-12-20 512-555-0147, posted 12.20.2026 512.555.0147', 'Start 2026-12-20 [phone], posted 12.20.2026 [phone]']
  ])('takes out the contact details in %j', (text, expected) => {
    expect(forClaude(text)).toBe(expected);
  });

  it.each([
    ["Hi, I'm John Smith and need a pool builder in Austin, Texas", "Hi, I'm [name] and need a pool builder in Austin, Texas"],
    ['Looking for a designer. Contact Maria Silva (or Kevin)', 'Looking for a designer. Contact [name] (or [name])'],
    ['NEED A POOL BUILDER - ASK FOR DAVE', 'NEED A POOL BUILDER - ASK FOR [name]'],
    ['Meu nome é João Pereira, preciso de um site em São Paulo', 'Meu nome é [name], preciso de um site em São Paulo'],
    ['Need a logo. Regards, Priya Raman', 'Need a logo. Regards, [name]'],
    ['Contact Maria Silva, CA based', 'Contact [name], CA based'],
    ['Maria Silva, IN need of a pool', '[name], IN need of a pool'],
    ['Contact Maria Silva MS for the plans', 'Contact [name] for the plans'],
    ['Maria, OK with any style', '[name], OK with any style'],
    ['Call Santa Maria Silva or Santa Smith', 'Call [name] or [name]'],
    ['Sarah London here, need a site', '[name] here, need a site']
  ])('takes out the names in %j', (text, expected) => {
    expect(forClaude(text)).toBe(expected);
  });

  it.each([
    'Budget $5,000 - $10,000, or 5000-10000 for both, starting 2026-12-20 or 12/20/2026',
    'Season 2025-2026, $12345678 raised, 10000000 users, sizes 100 200 300',
    'Pool builder in Charlotte, NC or Madison Wisconsin, near New York City',
    'Based in Madison, WI, paying 550-1000 a month',
    'Marion, IL: pool builder wanted',
    'Pool builder in Jackson, MS',
    'Tyler  TX, deck repair',
    '$12345678 raised, hiring now',
    'Looking For A Web Developer In San Diego For Shopify Plus Store',
    'Pool builder in Santa Monica or Santa Barbara',
    'Budget R$ 2.500-10.000, $2.500-10.000, €1.200.000 - 2.400.000 or 2.500-10.000 €',
    'React/Node.js dev, 3-5 years, 40 hours a week at 9:30'
  ])('leaves prices, dates, places and the work itself in %j', text => {
    expect(forClaude(text)).toBe(text);
  });

  const word = fc.stringMatching(/^[a-z]{2,10}$/);
  const around = fc.array(fc.constantFrom('need', 'a', 'pool', 'builder', 'in', 'Texas', 'soon', 'budget', '$500', '$1,000', '2026-12-20', '12/20/2026'), { maxLength: 6 }).map(words => words.join(' '));

  it('lets no email address or username through, wherever it is in the text', async () => {
    await fc.assert(
      fc.property(around, around, word, word, fc.constantFrom('com', 'net', 'com.br', 'io'), (before, after, user, host, ending) => {
        const text = forClaude(`${before} ${user}@${host}.${ending} ${after} @${user}9`);
        expect(text).not.toContain('@');
        expect(text).not.toContain(`${user}9`);
        expect(text).toContain('[email]');
      })
    );
  });

  it('lets no phone number through, however it is set out', async () => {
    // None ends in the year of the dates around it, which stay.
    const digits = (length: number) => fc.stringMatching(new RegExp(`^[2-9]\\d{${length - 1}}$`));
    await fc.assert(
      fc.property(around, around, digits(3), digits(3), digits(4).filter(line => line !== '2026'), fc.constantFrom('-', '.', ' '), fc.constantFrom('', '+1 ', '1-'), (before, after, area, exchange, line, gap, country) => {
        for (const phone of [`${country}${area}${gap}${exchange}${gap}${line}`, `${country}(${area}) ${exchange}${gap}${line}`, `${area}${exchange}${line}`]) {
          const text = forClaude(`${before} ${phone} ${after}`);
          expect(text).not.toContain(line);
          expect(text).toContain('[phone]');
        }
      })
    );
  });

  it('lets no phone number through that ends like the year of a date beside it', () => {
    expect(forClaude('Call +1 512-555-2026 before 3 May 2026.')).toBe('Call [phone] before 3 May 2026.');
  });

  it('lets no name through after words that introduce one', async () => {
    const name = fc.stringMatching(/^[A-ZÀ-ÖØ-Ý][a-zà-öø-ÿ]{2,8}$/u);
    const cue = fc.constantFrom('my name is', 'My name is', 'Regards,', 'ask for', 'Posted by', 'Meu nome é', 'Me chamo', 'Mrs.', 'Dr');
    await fc.assert(
      fc.property(around, around, cue, name, fc.option(name, { nil: undefined }), (before, after, cue, first, last) => {
        const text = forClaude(`${before} ${cue} ${last === undefined ? first : `${first} ${last}`}, ${after}`);
        expect(text).not.toContain(first);
        if (last !== undefined) expect(text).not.toContain(last);
        expect(text).toContain('[name]');
      })
    );
  });
});

describe('withoutContacts', () => {
  it.each(['Austin', 'Austin, Dallas and Houston', 'Greater Austin', 'Grant writing', 'Mason', 'Bill collection'])('leaves the place or trade %j, though it reads as a name', text => {
    expect(withoutContacts(text)).toBe(text);
  });

  it('takes out contact details, and names after words that introduce one', () => {
    expect(withoutContacts('Pools in Austin, ask for Dave, joe@pools.example, @joe, 512-555-0147 or pools.example at https://pools.example')).toBe('Pools in Austin, ask for [name], [email], [username], [phone] or pools.example at [link]');
  });
});
