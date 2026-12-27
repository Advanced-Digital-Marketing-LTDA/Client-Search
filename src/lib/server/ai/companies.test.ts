import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from '../testing/claude-stand-in.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { ANSWER_TRIES, claudeClient } from './claude.js';
import { CHECKED_AT_ONCE, checkCompanies, suggestWords } from './companies.js';
import { STANDARD_MODELS } from './models.js';

let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(() => standIn.close());

const signal = new AbortController().signal;
const logs = captureLogs();
const claude = () => ({ client: claudeClient(logs.logger, standIn.origin, 'sk-ant-1'), ...STANDARD_MODELS.reading });
const lastAsked = () => claudeRequest(standIn.received().at(-1)!);
const sought = { kind: 'estamparia', place: 'Campinas, SP' };
const company = (title: string, text = 'Camisetas') => ({ title, text });
const verdict = (number: number, over = {}) => ({ number, rightKind: true, place: 'there', city: 'Campinas', ...over });

describe('checkCompanies', () => {
  const check = (companies: ReturnType<typeof company>[]) => checkCompanies(claude(), logs.logger, signal, { ...sought, companies });

  it('keeps the companies of the right kind that are not somewhere else, with the town each says', async () => {
    const [here, unsaid, away, other] = [company('A'), company('B'), company('C'), company('D')];
    standIn.answer(MESSAGES_PATH, claudeAnswer({ companies: [verdict(4, { rightKind: false }), verdict(1), verdict(2, { place: 'unsaid', city: null }), verdict(3, { place: 'elsewhere', city: 'Recife' })] }));
    expect(await check([here!, unsaid!, away!, other!])).toEqual([{ company: here, city: 'Campinas' }, { company: unsaid, city: null }]);
    expect(logs.lines().at(-1)).toMatchObject({ level: 20, msg: 'Instagram companies checked', checked: 4, kept: 2 });
  });

  it('sends the kind and place, and each company with contact details taken out', async () => {
    standIn.answer(MESSAGES_PATH, claudeAnswer({ companies: [verdict(1)] }));
    await check([company('Kong Prints (@kong)', 'Mail hi@kong.com or 512-555-0147')]);
    expect(lastAsked().context).toEqual(sought);
    expect(lastAsked().input).toEqual({ companies: [{ number: 1, title: 'Kong Prints ([username])', text: 'Mail [email] or [phone]', namesPlace: false }] });
  });

  it('tells Claude whether an account names the place, since a town that is also a first name is taken out of its text', async () => {
    const named = async (place: string, title: string, text: string) => {
      standIn.answer(MESSAGES_PATH, claudeAnswer({ companies: [verdict(1)] }));
      await checkCompanies(claude(), logs.logger, signal, { kind: 'print shop', place, companies: [company(title, text)] });
      return lastAsked().input.companies;
    };
    expect(await named('Charlotte, NC', 'Kong Prints', 'Print shop in CHARLOTTE')).toMatchObject([{ namesPlace: true }]);
    expect(await named('São José dos Campos', 'Silk Sao Jose dos Campos', '')).toMatchObject([{ namesPlace: true }]);
    expect(await named('Rio, RJ', 'Kong Prints', 'Trabalho sério, rio-claro')).toMatchObject([{ namesPlace: true }]);
    expect(await named('Rio, RJ', 'Kong Prints', 'Trabalho sério')).toMatchObject([{ namesPlace: false }]);
    expect(await named('Austin', 'Kong Prints', 'Print shop in Dallas')).toMatchObject([{ namesPlace: false }]);
  });

  it('checks a long list in parts, and asks nothing for an empty one', async () => {
    const all = Array.from({ length: CHECKED_AT_ONCE + 1 }, (_, at) => company(`Shop ${at}`));
    standIn.respond(MESSAGES_PATH, request => claudeAnswer({ companies: (claudeRequest(request).input as { companies: { number: number }[] }).companies.map(({ number }) => verdict(number)) }));
    const asked = standIn.received().length;
    expect((await check(all)).map(kept => kept.company)).toEqual(all);
    const sizes = standIn.received().slice(asked).map(request => (claudeRequest(request).input as { companies: unknown[] }).companies.length);
    expect(sizes.toSorted((one, other) => one - other)).toEqual([1, CHECKED_AT_ONCE]);
    const before = standIn.received().length;
    expect(await check([])).toEqual([]);
    expect(standIn.received()).toHaveLength(before);
  });

  it('leaves out only the companies whose town cannot be used, and counts them', async () => {
    const towns = fc.oneof(fc.constant(null), fc.constantFrom('Campinas', ' Recife '), fc.constantFrom('[name]', ' ', 'a'.repeat(81)));
    await fc.assert(
      fc.asyncProperty(fc.array(fc.record({ city: towns, rightKind: fc.boolean(), place: fc.constantFrom('there', 'unsaid', 'elsewhere') }), { minLength: 1, maxLength: CHECKED_AT_ONCE + 5, size: 'max' }), async judged => {
        const all = judged.map((_, at) => company(`Shop ${at}`));
        standIn.respond(MESSAGES_PATH, request => {
          const { companies } = claudeRequest(request).input as { companies: { number: number; title: string }[] };
          return claudeAnswer({ companies: companies.map(({ number, title }) => verdict(number, judged[Number(title.slice('Shop '.length))])) });
        });
        const wanted = judged.flatMap(({ city, rightKind, place }, at) => (rightKind && place !== 'elsewhere' ? [{ company: all[at], city: city && city.trim() }] : []));
        const usable = wanted.filter(({ city }) => city === null || ['Campinas', 'Recife'].includes(city));
        const before = logs.lines().length;
        expect(await check(all)).toEqual(usable);
        const unusable = wanted.length - usable.length;
        expect(logs.lines().slice(before).filter(({ level }) => level === 40)).toMatchObject(unusable === 0 ? [] : [{ msg: 'Instagram companies left out: Claude gave a town that cannot be used', unusable, checked: judged.length }]);
      }),
      { numRuns: 25 }
    );
  });

  it('leaves out only the companies whose verdicts do not fit', async () => {
    const [good, odd] = [company('A'), company('B')];
    standIn.answer(MESSAGES_PATH, claudeAnswer({ companies: [verdict(1), verdict(2, { place: 'nearby' })] }));
    const before = logs.lines().length;
    expect(await check([good, odd])).toEqual([{ company: good, city: 'Campinas' }]);
    expect(logs.lines().slice(before).filter(({ level }) => level === 40)).toMatchObject([{ msg: 'Verdicts left out: they do not fit', unusable: 1, of: 2, problems: ['place invalid_value'] }]);
  });

  it('takes no answer that leaves out a company, repeats one or names one that is not there', async () => {
    for (const companies of [[verdict(1)], [verdict(1), verdict(1)], [verdict(1), verdict(3)], [verdict(1), verdict(2), verdict(2)]]) {
      for (let n = 0; n < ANSWER_TRIES; n += 1) standIn.answer(MESSAGES_PATH, claudeAnswer({ companies }));
      await expect(check([company('A'), company('B')])).rejects.toThrow(/^Claude gave no usable answer/);
    }
  });
});

describe('suggestWords', () => {
  const suggest = (words: string[]) => {
    standIn.answer(MESSAGES_PATH, claudeAnswer({ words }));
    return suggestWords(claude(), logs.logger, signal, sought);
  };

  it('gives the other words such companies use, without the one typed', async () => {
    expect(await suggest(['serigrafia', 'Estamparia ', 'silk', 'DTF'])).toEqual(['serigrafia', 'silk', 'DTF']);
    expect(lastAsked().context).toEqual(sought);
    expect(logs.lines().at(-1)).toMatchObject({ level: 20, msg: 'Words for an Instagram search suggested', words: 3 });
  });

  it('gives Claude a place that is also a first name', async () => {
    standIn.answer(MESSAGES_PATH, claudeAnswer({ words: ['screen printing'] }));
    await suggestWords(claude(), logs.logger, signal, { kind: 'print shop', place: 'Austin' });
    expect(lastAsked().context).toEqual({ kind: 'print shop', place: 'Austin' });
  });

  it('takes no list that repeats a word, holds a mark, is too long or has only the word typed', async () => {
    for (const words of [['silk', 'Silk'], ['[name]'], [], ['Estamparia '], Array.from({ length: 9 }, (_, at) => `word ${at}`), ['a'.repeat(81)]]) {
      for (let n = 1; n < ANSWER_TRIES; n += 1) standIn.answer(MESSAGES_PATH, claudeAnswer({ words }));
      await expect(suggest(words)).rejects.toThrow(/^Claude gave no usable answer/);
    }
  });
});
