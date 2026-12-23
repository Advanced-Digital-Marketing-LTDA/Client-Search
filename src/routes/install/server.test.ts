import { afterAll, beforeAll, expect, it } from 'vitest';
import { TEST_CERTIFICATE } from '#lib/server/testing/android.js';
import { outcomeOf, startWebApp, webEvent, type WebApp } from '#lib/server/testing/web.js';
import { GET } from '../[x+2e]well-known/assetlinks.json/+server.js';
import { load } from './+page.server.js';

const download = 'https://downloads.example/clientsearch.apk';
let app: WebApp;
beforeAll(async () => {
  app = await startWebApp({ ORIGIN: 'https://my.search.example', ANDROID_CERT_SHA256: TEST_CERTIFICATE, ANDROID_APP_URL: download });
});
afterAll(() => app.close());

it('offers the Android app to a visitor who is not signed in', async () => {
  expect(await outcomeOf(async () => load((await webEvent(app.connection, '/install')) as never))).toEqual({ data: { download } });
});

it('vouches for the app of its own host, signed with its certificate, and for no other', async () => {
  const response = await GET((await webEvent(app.connection, '/.well-known/assetlinks.json')) as never);
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(await response.json()).toEqual([{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: 'example.search.my.clientsearch', sha256_cert_fingerprints: [TEST_CERTIFICATE] } }]);
});
