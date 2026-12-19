import { describe, expect, it } from 'vitest';
import { generate } from 'lean-qr';
import { qrDataUrl } from './qr.js';

/** Reads the drawn modules back from the SVG: a module is dark when the path winds around its centre (non-zero rule). */
function drawnModules(svg: string, size: number): boolean[][] {
  const path = /<path [^>]*d="([^"]+)"[^>]*fill="black"/.exec(svg)?.[1];
  if (path === undefined) throw new Error('no black path in the SVG');
  const edges: Array<{ x: number; from: number; to: number }> = [];
  for (const shape of path.split('Z').filter(Boolean)) {
    const points = [...shape.matchAll(/[ML](-?\d+) (-?\d+)/g)].map(([, x, y]) => [Number(x), Number(y)] as const);
    points.forEach(([x, y], i) => {
      const [nx, ny] = points[(i + 1) % points.length]!;
      if (x === nx && y !== ny) edges.push({ x, from: y, to: ny });
    });
  }
  return Array.from({ length: size }, (_, row) =>
    Array.from({ length: size }, (_, column) => {
      const [cx, cy] = [column + 0.5, row + 0.5];
      const winding = edges.reduce((sum, edge) => (edge.x > cx && cy > Math.min(edge.from, edge.to) && cy < Math.max(edge.from, edge.to) ? sum + Math.sign(edge.to - edge.from) : sum), 0);
      return winding !== 0;
    })
  );
}

const expected = (text: string) => {
  const code = generate(text);
  return Array.from({ length: code.size }, (_, row) => Array.from({ length: code.size }, (_, column) => code.get(column, row)));
};

describe('qrDataUrl', () => {
  it('draws exactly the modules of the text, black on white, 240 pixels square with a four-module quiet zone', () => {
    const text = 'otpauth://totp/ClientSearch:person@clientsearch.example?secret=ABC';
    const [header, body = ''] = qrDataUrl(text).split(',');
    expect(header).toBe('data:image/svg+xml;base64');
    const svg = Buffer.from(body, 'base64').toString('utf8');
    const size = generate(text).size;
    expect(svg).toMatch(new RegExp(`viewBox="-4 -4 ${size + 8} ${size + 8}" width="240" height="240"`));
    expect(svg).toMatch(/<rect x="-4" y="-4" width="\d+" height="\d+" fill="white">/);
    const drawn = drawnModules(svg, size);
    expect(drawn).toEqual(expected(text));
    expect(drawn).not.toEqual(expected(text.replace('ABC', 'ABD')));
  });
});
