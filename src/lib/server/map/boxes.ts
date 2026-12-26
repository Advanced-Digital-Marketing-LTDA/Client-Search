import { z } from 'zod';

const latitude = z.number().min(-90).max(90);
const longitude = z.number().min(-180).max(180);

/** A part of the map between two parallels and two meridians, in degrees. One over the date line has its east below its west. */
export const boxShape = z
  .object({ south: latitude, west: longitude, north: latitude, east: longitude })
  .refine(({ south, north }) => south < north, 'The box has no height')
  .refine(({ west, east }) => west !== east, 'The box has no width');
export type Box = z.infer<typeof boxShape>;

/** The least height a box is cut down to, about the length of a building. */
export const SMALLEST_DEGREES = 0.0005;

const width = ({ west, east }: Box) => (east > west ? east - west : east - west + 360);

/** Whether a box is large enough to cut. */
export const canSplit = ({ south, north }: Box): boolean => (north - south) / 2 >= SMALLEST_DEGREES;

/** The four quarters of a box, which cover all of it. */
export function quarters(box: Box): Box[] {
  const { south, west, north, east } = box;
  const lat = (south + north) / 2;
  const middle = west + width(box) / 2;
  const lng = middle > 180 ? middle - 360 : middle;
  return [
    { south, west, north: lat, east: lng },
    { south, west: lng, north: lat, east },
    { south: lat, west, north, east: lng },
    { south: lat, west: lng, north, east }
  ];
}
