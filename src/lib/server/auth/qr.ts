import { generate } from 'lean-qr';
import { toSvgDataURL } from 'lean-qr/extras/svg';

/** A QR code of the text as an SVG data URL, black on white with the quiet zone scanners need. */
export function qrDataUrl(text: string): string {
  return toSvgDataURL(generate(text), { on: 'black', off: 'white', pad: 4, width: 240, height: 240 });
}
