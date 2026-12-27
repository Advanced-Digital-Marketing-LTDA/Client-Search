import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { JPEG } from '../testing/browser.js';
import { claudeAnswer, claudeRequest, MESSAGES_PATH } from '../testing/claude-stand-in.js';
import { captureLogs } from '../testing/log-capture.js';
import { startSearchStandIn, type SearchStandIn } from '../testing/search-stand-in.js';
import { ANSWER_TRIES, claudeClient, ClaudeUnusable } from './claude.js';
import { judged, judgeDesign } from './design.js';
import { STANDARD_MODELS } from './models.js';

let standIn: SearchStandIn;
beforeAll(async () => {
  standIn = await startSearchStandIn();
});
afterAll(() => standIn.close());

const logs = captureLogs();
const pictures = { desktop: Buffer.concat([JPEG, Buffer.from('d')]), phone: Buffer.concat([JPEG, Buffer.from('p')]) };
const judge = () => judgeDesign({ client: claudeClient(logs.logger, standIn.origin, 'sk-ant-1'), ...STANDARD_MODELS.reading }, logs.logger, new AbortController().signal, pictures);
const poor = { page: 'website', score: 85, reasons: ['Text too small to read on a phone', 'Looks like it was made in 2005'] };

describe('judging a homepage by its pictures', () => {
  it('sends both, the computer’s first, and gives the score with its reasons', async () => {
    standIn.answer(MESSAGES_PATH, claudeAnswer(poor));
    expect(await judge()).toEqual(poor);
    const { pictures: sent, model, context } = claudeRequest(standIn.received().at(-1)!);
    expect(sent).toEqual([pictures.desktop, pictures.phone].map(file => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: file.toString('base64') } })));
    expect(model).toBe('claude-haiku-5-5');
    expect(context).toBeNull();
    expect(logs.lines().at(-1)).toMatchObject({ msg: 'Homepage judged', page: 'website', score: 85 });
  });

  it('gives no score to what is not the business’s website', async () => {
    for (const page of ['lost', 'blocked'] as const) {
      standIn.answer(MESSAGES_PATH, claudeAnswer({ page, score: null, reasons: [] }));
      expect(await judge()).toEqual({ page, score: null, reasons: [] });
    }
  });

  it('asks again for an answer that does not fit, then gives up', async () => {
    standIn.answer(MESSAGES_PATH, claudeAnswer({ ...poor, score: null }));
    standIn.answer(MESSAGES_PATH, claudeAnswer(poor));
    expect(await judge()).toEqual(poor);
    for (let tries = 0; tries < ANSWER_TRIES; tries += 1) standIn.answer(MESSAGES_PATH, claudeAnswer({ ...poor, score: 101 }));
    await expect(judge()).rejects.toBeInstanceOf(ClaudeUnusable);
  });

  it('takes a score and reasons for a website, and neither for anything else', async () => {
    const answers = fc.record({ page: fc.constantFrom('website', 'lost', 'blocked'), score: fc.option(fc.integer({ min: -5, max: 105 })), reasons: fc.array(fc.constantFrom('Hard to read', ' ', 'x'.repeat(161)), { maxLength: 4 }) });
    await fc.assert(fc.property(answers, answer => {
      const { page, score, reasons } = answer;
      const written = reasons.every(reason => reason === 'Hard to read');
      const scored = score !== null && score >= 0 && score <= 100 && written && reasons.length >= 1 && reasons.length <= 3;
      expect(judged.safeParse(answer).success).toBe(page === 'website' ? scored : score === null && reasons.length === 0);
    }));
  });
});
