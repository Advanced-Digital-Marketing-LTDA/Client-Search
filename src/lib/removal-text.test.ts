import { describe, expect, it } from 'vitest';
import { REMOVAL_TEXT } from './removal-text.js';

describe('the removal page’s wait message', () => {
  it('uses the singular for one minute and the plural otherwise, in each language', () => {
    expect([1, 2, 15].map(REMOVAL_TEXT.en.wait)).toEqual([
      'Too many requests from your network. Try again in 1 minute.',
      'Too many requests from your network. Try again in 2 minutes.',
      'Too many requests from your network. Try again in 15 minutes.'
    ]);
    expect([1, 2].map(REMOVAL_TEXT.pt.wait)).toEqual(['Muitas solicitações da sua rede. Tente de novo em 1 minuto.', 'Muitas solicitações da sua rede. Tente de novo em 2 minutos.']);
  });
});
