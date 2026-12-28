import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HIRES, type Hire } from '../../map.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from '../testing/claude-stand-in.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import type { FoundAd } from '../openings/search.js';
import { ANSWER_TRIES, claudeClient } from './claude.js';
import { STANDARD_MODELS } from './models.js';
import { CHECKED_AT_ONCE, checkOpenings, suggestSearches } from './openings.js';

let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(() => standIn.close());

const signal = new AbortController().signal;
const logs = captureLogs();
const claude = () => ({ client: claudeClient(logs.logger, standIn.origin, 'sk-ant-1'), ...STANDARD_MODELS.reading });
const lastAsked = () => claudeRequest(standIn.received().at(-1)!);
const wanted = { service: 'web design', businessTypes: ['dental clinic', 'brewery'], country: 'United States' };
const ad = (title: string, over: Partial<FoundAd> = {}): FoundAd => ({ key: title, title, company: 'Bright Dental', location: 'Austin, TX', details: ['3 days ago'], description: 'A new website.', url: 'https://jobs.example/1', board: 'Jobs', ...over });
const said = { business: 'dental clinic', pay: '$60 an hour', daysAgo: 3, summary: 'A clinic wants a website.' };
const verdict = (number: number, over = {}) => ({ number, hires: ['freelancer'], rightWork: true, rightBusiness: true, remote: true, ...said, ...over });
const answer = (...ads: ReturnType<typeof verdict>[]) => standIn.answer(MESSAGES_PATH, claudeAnswer({ ads }));
const check = (ads: FoundAd[], over = {}) => checkOpenings(claude(), logs.logger, signal, { ...wanted, ...over, ads });

describe('checkOpenings', () => {
  it('keeps the openings with what Claude says of each, in the order they were found', async () => {
    const [first, second] = [ad('A'), ad('B')];
    answer(verdict(2, { hires: ['contractor', 'agency', 'freelancer'], business: null, pay: null, daysAgo: null, summary: ' Any studio. ' }), verdict(1));
    expect(await check([first, second])).toEqual([
      { ...first, ...said, hires: ['freelancer'] },
      { ...second, hires: ['freelancer', 'contractor', 'agency'], business: null, pay: null, daysAgo: null, summary: 'Any studio.' }
    ]);
    expect(logs.lines().at(-1)).toMatchObject({ level: 20, msg: 'Job openings checked', checked: 2, kept: 2 });
  });

  it('keeps an opening only when it is for that work, at such a business, remote, and open to a freelancer or an agency', async () => {
    const judged = fc.record({ hires: fc.subarray([...HIRES]), rightWork: fc.boolean(), rightBusiness: fc.boolean(), remote: fc.boolean(), summary: fc.constantFrom('Fine.', '[name] wants a site', ' ', 'a'.repeat(401)) });
    await fc.assert(
      fc.asyncProperty(fc.array(judged, { minLength: 1, maxLength: CHECKED_AT_ONCE + 5, size: 'max' }), async verdicts => {
        standIn.respond(MESSAGES_PATH, request => claudeAnswer({ ads: (claudeRequest(request).input as { ads: { number: number; title: string }[] }).ads.map(({ number, title }) => verdict(number, verdicts[Number(title.slice('Job '.length))])) }));
        const fits = verdicts.flatMap(({ hires, rightWork, rightBusiness, remote, summary }, at) => (hires.some(hire => hire !== 'contractor') && rightWork && rightBusiness && remote ? [{ key: `Job ${at}`, hires: hires as Hire[], summary }] : []));
        const usable = fits.filter(({ summary }) => summary === 'Fine.');
        const before = logs.lines().length;
        expect((await check(verdicts.map((_, at) => ad(`Job ${at}`)))).map(({ key, hires, summary }) => ({ key, hires, summary }))).toEqual(usable);
        const [notRemote, contractOnly] = [verdicts.filter(({ remote }) => !remote).length, verdicts.filter(({ hires }) => hires.join() === 'contractor').length];
        expect(logs.lines().at(-1)).toMatchObject({ msg: 'Job openings checked', notRemote, contractOnly, longerThanRead: 0 });
        const unusable = fits.length - usable.length;
        expect(logs.lines().slice(before).filter(({ level }) => level === 40)).toMatchObject(unusable === 0 ? [] : [{ msg: 'Job openings left out: what Claude said of them cannot be used', unusable, checked: verdicts.length }]);
      }),
      { numRuns: 25 }
    );
  });

  it('sends what is wanted, and each ad without contact details and names, cut to its start', async () => {
    answer(verdict(1), verdict(2));
    await check([ad('Designer, mail hi@bright.com', { details: ['Call 512-555-0147'], description: `Ask for Joe. ${'word '.repeat(2_000)}` }), ad('B', { location: null, company: '@bright' })]);
    expect(lastAsked().context).toEqual(wanted);
    expect(logs.lines().at(-1)).toMatchObject({ msg: 'Job openings checked', longerThanRead: 1 });
    const [first, second] = (lastAsked().input as { ads: { text: string }[] }).ads;
    expect(first).toMatchObject({ number: 1, title: 'Designer, mail [email]', company: 'Bright Dental', location: 'Austin, TX', details: ['Call [phone]'] });
    expect(first!.text).toHaveLength(4_000);
    expect(first!.text).toMatch(/^Ask for \[name\]\. word word /);
    expect(second).toMatchObject({ number: 2, company: '[username]', location: null });
  });

  it('checks a long list in parts, and asks nothing for an empty one', async () => {
    standIn.respond(MESSAGES_PATH, request => claudeAnswer({ ads: (claudeRequest(request).input as { ads: { number: number }[] }).ads.map(({ number }) => verdict(number)) }));
    const before = standIn.received().length;
    const all = Array.from({ length: CHECKED_AT_ONCE + 1 }, (_, at) => ad(`Job ${at}`));
    expect((await check(all)).map(({ key }) => key)).toEqual(all.map(({ key }) => key));
    expect(standIn.received().length - before).toBe(2);
    expect(await check([])).toEqual([]);
    expect(standIn.received().length - before).toBe(2);
  });

  it('leaves out an opening whose pay, business or age cannot be used', async () => {
    const odd = [{ pay: '[phone]' }, { business: 'a'.repeat(81) }, { daysAgo: -1 }, { daysAgo: 3_651 }];
    answer(...odd.map((over, at) => verdict(at + 1, over)), verdict(odd.length + 1));
    const before = logs.lines().length;
    expect((await check([...odd.map((_, at) => ad(`Odd ${at}`)), ad('Good')])).map(({ key }) => key)).toEqual(['Good']);
    // The log names the fields, and never what Claude said.
    expect(logs.lines().slice(before).filter(({ level }) => level === 40)).toMatchObject([{ unusable: 4, problems: ['pay custom', 'business too_big', 'daysAgo too_small', 'daysAgo too_big'] }]);
  });

  it('takes what is as long, or as old, as may be', async () => {
    const most = [{ business: 'a'.repeat(80) }, { pay: 'a'.repeat(120) }, { daysAgo: 0 }, { daysAgo: 3_650 }, { summary: 'a'.repeat(400) }];
    answer(...most.map((over, at) => verdict(at + 1, over)));
    expect(await check(most.map((_, at) => ad(`Most ${at}`)))).toMatchObject(most);
  });

  it('leaves out only the ads whose verdicts do not fit, and never tells what they said', async () => {
    answer(verdict(1), verdict(2, { hires: ['consultant'] }), verdict('3' as never), verdict(4));
    const before = logs.lines().length;
    expect((await check(['A', 'B', 'C', 'D'].map(title => ad(title)))).map(({ key }) => key)).toEqual(['A', 'D']);
    expect(logs.lines().slice(before).filter(({ level }) => level === 40)).toMatchObject([{ msg: 'Verdicts left out: they do not fit', unusable: 2, of: 4, problems: ['hires.0 invalid_value', 'number invalid_type'] }]);
  });

  it('takes no answer in which no verdict fits', async () => {
    for (let n = 0; n < ANSWER_TRIES; n += 1) answer(verdict(1, { remote: 'yes' }));
    await expect(check([ad('A')])).rejects.toThrow(/^Claude gave no usable answer/);
  });

  it('takes no answer that does not judge each ad once', async () => {
    for (const ads of [[verdict(1)], [verdict(1), verdict(1)], [verdict(0), verdict(1)], [verdict(1), verdict(3)]]) {
      for (let n = 0; n < ANSWER_TRIES; n += 1) answer(...ads);
      await expect(check([ad('A'), ad('B')])).rejects.toThrow(/^Claude gave no usable answer/);
    }
  });
});

describe('suggestSearches', () => {
  const suggest = (words: string[]) => {
    standIn.answer(MESSAGES_PATH, claudeAnswer({ words }));
    return suggestSearches(claude(), logs.logger, signal, wanted);
  };

  it('gives searches for the service, told what kinds of business and in which country', async () => {
    expect(await suggest([' freelance web designer jobs ', 'contract web designer jobs'])).toEqual(['freelance web designer jobs', 'contract web designer jobs']);
    expect(lastAsked().context).toEqual(wanted);
  });

  it('takes no list that is empty or too long, repeats a search, holds a mark or has one that is too long', async () => {
    for (const words of [[], Array.from({ length: 9 }, (_, at) => `search ${at}`), ['web jobs', 'Web  jobs'], ['[name] jobs'], ['a'.repeat(101)]]) {
      for (let n = 1; n < ANSWER_TRIES; n += 1) standIn.answer(MESSAGES_PATH, claudeAnswer({ words }));
      await expect(suggest(words)).rejects.toThrow(/^Claude gave no usable answer/);
    }
  });
});
