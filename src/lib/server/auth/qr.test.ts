import { describe, expect, it } from 'vitest';
import { generate } from 'lean-qr';
import { qrDataUrl } from './qr.js';

describe('qrDataUrl', () => {
  it('draws the text as black modules on white, 240 pixels square with a four-module quiet zone', () => {
    const text = 'otpauth://totp/ClientSearch:person@clientsearch.example?secret=ABC';
    const [header, body = ''] = qrDataUrl(text).split(',');
    expect(header).toBe('data:image/svg+xml;base64');
    const svg = Buffer.from(body, 'base64').toString('utf8');
    const modules = generate(text).size;
    expect(svg).toContain('width="240"');
    expect(svg).toContain('height="240"');
    expect(svg).toContain(`viewBox="-4 -4 ${modules + 8} ${modules + 8}"`);
    expect(svg).toMatch(/<rect [^>]*fill="white"/);
    expect(svg).toMatch(/<path [^>]*fill="black"/);
  });
});
