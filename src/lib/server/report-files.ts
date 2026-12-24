import { createRequire } from 'node:module';
import { buffer } from 'node:stream/consumers';
import PDFDocument from 'pdfkit';
import type { Logger } from 'pino';
import { ACTION_NAMES } from '#lib/finds.js';
import { actionFacts, communityText, doneText, sectionsOf } from '#lib/reports.js';
import { monthText } from '#lib/text.js';
import type { Report, ReportedAction } from './reports.js';

const COLUMNS = ['Date', 'Kind', 'Action', 'Platform', 'Community', 'Post', 'Post link', 'Own link'];

/** A cell as spreadsheets read it: quoted, and never run as a formula, which full-width signs can start too. */
const cell = (text: string) => `"${text.replace(/^(?=[=+\-@\t\r\n＝＋－＠])/, "'").replaceAll('"', '""')}"`;

/** A report as a spreadsheet file. It starts with a byte order mark, without which Excel misreads accents. */
export function reportCsv({ actions }: Report): string {
  const rows = actions.map(({ day, sales, type, site, community, title, url, ownUrl }) => [day, sales ? 'Sales' : 'Ordinary', ACTION_NAMES[type], site, community ?? '', title, url, ownUrl ?? '']);
  const lines = [COLUMNS, ...rows].map(row => row.map(cell).join(',') + '\r\n');
  return '\uFEFF' + lines.join('');
}

const { resolve } = createRequire(import.meta.url);
const FONTS = { regular: resolve('@expo-google-fonts/noto-sans/400Regular/NotoSans_400Regular.ttf'), bold: resolve('@expo-google-fonts/noto-sans/700Bold/NotoSans_700Bold.ttf') };

/** Writes a link. A link in a PDF is plain ASCII, so accents in it are written as browsers send them. */
const writeLink = (doc: PDFKit.PDFDocument, text: string, link: string) => doc.fillColor('#1d5bd8').text(text, { link: new URL(link).href, underline: true }).fillColor('black');

/** Writes one thing that was done, with the links to its post and to the user's own. */
function writeAction(doc: PDFKit.PDFDocument, action: ReportedAction): void {
  doc.moveDown();
  writeLink(doc, action.title, action.url);
  doc.fillColor('#5c6066').text(actionFacts(action)).fillColor('black');
  if (action.ownUrl) writeLink(doc, `See the ${ACTION_NAMES[action.type].toLowerCase()}`, action.ownUrl);
}

/** A report as a PDF, with its links to press. */
export async function reportPdf(logger: Logger, { client, month, final, actions, communities }: Report): Promise<Uint8Array<ArrayBuffer>> {
  const title = `${client}, ${monthText(month)}`;
  // Its own fonts, which hold accents, Greek and Cyrillic; those built into PDF hold none of the last two.
  const doc = new PDFDocument({ size: 'A4', margin: 48, font: FONTS.regular, lang: 'en', displayTitle: true, info: { Title: title } });
  const file = buffer(doc);
  doc.font(FONTS.bold).fontSize(20).text(title);
  doc.font(FONTS.regular).fontSize(11).text(`${doneText({ sales: actions.filter(({ sales }) => sales).length, ordinary: actions.filter(({ sales }) => !sales).length })}${final ? '' : ' so far'}`);
  for (const community of communities) doc.text(communityText(community));
  const sections = sectionsOf(actions);
  for (const section of sections) {
    // The line under the title says as much already when there is one alone.
    if (sections.length > 1) doc.moveDown().font(FONTS.bold).fontSize(14).text(section.title).font(FONTS.regular).fontSize(11);
    for (const action of section.actions) writeAction(doc, action);
  }
  doc.end();
  const bytes = await file;
  logger.debug({ month, actions: actions.length, bytes: bytes.length }, 'Report PDF written');
  return new Uint8Array(bytes);
}
