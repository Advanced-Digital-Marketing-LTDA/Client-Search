/** The path the browser's container takes a homepage's address at. */
export const PHOTO_PATH = '/photo';

/** How the pictures of a homepage are cut, in pixels: its top, as wide as a computer or a phone shows it. */
export const VIEWS = { desktop: { width: 1280, height: 1600 }, phone: { width: 390, height: 1400 } } as const;
export type View = keyof typeof VIEWS;

/** A homepage's pictures as JPEG files, or none when it did not open. `url` is the address the browser ended at, or was last sent to. */
export type Photo = { url: string } & ({ shown: true; desktop: Buffer; phone: Buffer } | { shown: false });
