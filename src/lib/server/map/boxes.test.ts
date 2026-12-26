import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { boxShape, canSplit, quarters, SMALLEST_DEGREES, type Box } from './boxes.js';

/** Degrees that halve exactly, so a point on an edge is on it in the quarters too. */
const degrees = (min: number, max: number) => fc.integer({ min: min * 64, max: max * 64 }).map(step => step / 64);
const boxes = fc.record({ south: degrees(-90, 89), height: degrees(1, 60), west: degrees(-180, 179), width: degrees(1, 300) }).map(({ south, height, west, width }) => {
  const east = west + width;
  return { south, north: Math.min(90, south + height), west, east: east > 180 ? east - 360 : east };
});
const widthOf = ({ west, east }: Box) => (east > west ? east - west : east - west + 360);
const holds = (box: Box, { lat, lng }: { lat: number; lng: number }) => {
  const from = (lng - box.west + 360) % 360;
  return lat >= box.south && lat <= box.north && from <= widthOf(box);
};

describe('quarters', () => {
  it('cuts a box into four halves of each side', () => {
    expect(quarters({ south: 30, west: -98, north: 31, east: -97 })).toEqual([
      { south: 30, west: -98, north: 30.5, east: -97.5 },
      { south: 30, west: -97.5, north: 30.5, east: -97 },
      { south: 30.5, west: -98, north: 31, east: -97.5 },
      { south: 30.5, west: -97.5, north: 31, east: -97 }
    ]);
  });
  it('cuts a box over the date line on it', () => {
    expect(quarters({ south: -20, west: 178, north: -16, east: -178 }).map(({ west, east }) => [west, east])).toEqual([[178, 180], [180, -178], [178, 180], [180, -178]]);
    expect(quarters({ south: -20, west: 176, north: -16, east: -170 }).map(({ west, east }) => [west, east])).toEqual([[176, -177], [-177, -170], [176, -177], [-177, -170]]);
  });
  it('holds any point of the box in a quarter, and the quarters are as large as the box together', async () => {
    await fc.assert(
      fc.property(boxes, fc.double({ min: 0, max: 1, noNaN: true }), fc.double({ min: 0, max: 1, noNaN: true }), (box, up, along) => {
        const cut = quarters(box);
        // A job carries them, so each must read as a box again.
        for (const each of cut) expect(boxShape.parse(each)).toEqual(each);
        const lng = box.west + along * widthOf(box);
        const point = { lat: box.south + up * (box.north - box.south), lng: lng > 180 ? lng - 360 : lng };
        expect(cut.some(each => holds(each, point))).toBe(true);
        expect(cut.reduce((area, each) => area + widthOf(each) * (each.north - each.south), 0)).toBeCloseTo(widthOf(box) * (box.north - box.south), 6);
        for (const { west, east } of cut) expect(Math.max(Math.abs(west), Math.abs(east))).toBeLessThanOrEqual(180);
      })
    );
  });
});

describe('canSplit', () => {
  it('says no once the halves would be lower than the least height', () => {
    const box = (size: number) => ({ south: 0, west: 0, north: size, east: 1 });
    expect(canSplit(box(SMALLEST_DEGREES * 2))).toBe(true);
    expect(canSplit(box(SMALLEST_DEGREES * 1.9))).toBe(false);
  });
});
