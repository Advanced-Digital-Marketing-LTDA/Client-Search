import { chromium, errors, type Browser, type LaunchOptions, type Page } from 'playwright-core';
import type { Logger } from 'pino';
import { VIEWS, type Photo } from './photo.js';

/** How long each part of a photo may take, in milliseconds. */
export interface Waits {
  /** For the homepage to answer, and then to load the rest. */
  answer: number;
  load: number;
  /** For a loaded page to settle, such as a first slide to fade in, as a computer shows it and as a phone does. */
  settle: number;
  all: number;
}
const WAITS: Waits = { answer: 20_000, load: 10_000, settle: 1_500, all: 45_000 };
const QUALITY = 60;
/** What a phone shows at once. */
const PHONE = { width: VIEWS.phone.width, height: 844 };

/** How a browser is started: through which proxy it reaches websites, and what a test changes. */
export interface CameraSettings {
  proxy: string;
  launch?: LaunchOptions;
  waits?: Waits;
}

/** Whether a page's answer says there is no such page or that its server broke. */
const isBroken = (status: number): boolean => status === 404 || status === 410 || status >= 500;

const isWeb = (url: string): boolean => /^https?:/.test(url);

/** Waits until a page has loaded all of itself, or as much as it does in the time it has: many never finish, and show all the same. */
async function settle(logger: Logger, page: Page, waits: Waits): Promise<void> {
  try {
    await page.waitForLoadState('load', { timeout: waits.load });
  } catch (err) {
    if (!(err instanceof errors.TimeoutError)) throw err;
    logger.debug('Homepage still loading: photographed as far as it got');
  }
  await page.waitForTimeout(waits.settle);
}

/** Whether a page did not open for a reason of its own, which the browser names, or is a file it would download. Anything else is a fault here. */
const isOfPage = (err: unknown): boolean => err instanceof errors.TimeoutError || /net::ERR_|Download is starting/.test(String(err));

/** Opens a homepage and returns whether it shows. */
async function opens(logger: Logger, page: Page, url: string, waits: Waits): Promise<boolean> {
  try {
    const answer = await page.goto(url, { waitUntil: 'commit', timeout: waits.answer });
    if (answer === null || isBroken(answer.status())) {
      logger.info({ status: answer?.status() }, 'Homepage not photographed: its server answered with an error');
      return false;
    }
  } catch (err) {
    if (!isOfPage(err)) throw err;
    logger.info({ err }, 'Homepage not photographed: it did not open');
    return false;
  }
  await settle(logger, page, waits);
  // A script can send the page on to one that does not open, or to what is no website.
  return isWeb(page.url());
}

/**
 * The part of a page a phone's picture shows, given how wide the page lays itself out on one and how high it is. A page
 * not made for phones lays itself out as wide as for a computer, and a phone shows all of that width, made small.
 */
export function phoneClip(laidOut: number, high: number): { x: number; y: number; width: number; height: number; scale: number } {
  const scale = VIEWS.phone.width / laidOut;
  return { x: 0, y: 0, width: laidOut, height: Math.min(VIEWS.phone.height / scale, Math.max(high, PHONE.height / scale)), scale };
}

/** Takes the two pictures of the page that is open: as a computer shows it, then, without loading it again, as a phone does. */
async function shoot(page: Page, waits: Waits): Promise<{ desktop: Buffer; phone: Buffer }> {
  const desktop = await page.screenshot({ type: 'jpeg', quality: QUALITY, fullPage: true, clip: { x: 0, y: 0, ...VIEWS.desktop }, animations: 'disabled' });
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('Emulation.setDeviceMetricsOverride', { ...PHONE, deviceScaleFactor: 1, mobile: true });
  await page.waitForTimeout(waits.settle);
  const { cssLayoutViewport, cssContentSize } = await devtools.send('Page.getLayoutMetrics');
  const { data } = await devtools.send('Page.captureScreenshot', { format: 'jpeg', quality: QUALITY, captureBeyondViewport: true, clip: phoneClip(cssLayoutViewport.clientWidth, cssContentSize.height) });
  return { desktop, phone: Buffer.from(data, 'base64') };
}

/** What a photo is taken with: where the page was last sent, which it keeps up to date, how long to wait, and what to do when the page crashes. */
interface Shot {
  at: { url: string };
  waits: Waits;
  giveUp: () => void;
}

/** Photographs a homepage in this browser. */
async function photographIn(logger: Logger, browser: Browser, { at, waits, giveUp }: Shot): Promise<Photo> {
  const page = await browser.newPage({ viewport: { width: VIEWS.desktop.width, height: 800 }, serviceWorkers: 'block', acceptDownloads: false, locale: 'en-US' });
  page.on('crash', giveUp);
  page.on('request', asked => {
    const isPage = asked.isNavigationRequest() && asked.frame() === page.mainFrame();
    if (isPage && isWeb(asked.url())) at.url = asked.url();
  });
  if (!(await opens(logger, page, at.url, waits))) return { shown: false, url: at.url };
  return { shown: true, url: page.url(), ...(await shoot(page, waits)) };
}

/** Opens a homepage in a browser of its own, once, and photographs its top as a computer and as a phone shows it. Opens no other page of it. */
export async function photograph(logger: Logger, { proxy, launch, waits = WAITS }: CameraSettings, url: string): Promise<Photo> {
  const at = { url };
  let gaveUp = false;
  // Its container, which has no network, is what keeps the browser in, and Chromium's own sandbox cannot run in it.
  const browser = await chromium.launch({ chromiumSandbox: false, ...launch, proxy: { server: proxy, bypass: '<-loopback>' } });
  const giveUp = () => {
    gaveUp = true;
    void browser.close();
  };
  const timer = setTimeout(giveUp, waits.all);
  try {
    const photo = await photographIn(logger, browser, { at, waits, giveUp });
    logger.debug({ shown: photo.shown }, 'Homepage opened');
    return photo;
  } catch (err) {
    if (!gaveUp) throw err;
    logger.warn({ err }, 'Homepage not photographed: it crashed or kept the browser busy for too long');
    return { shown: false, url: at.url };
  } finally {
    clearTimeout(timer);
    await browser.close();
  }
}
