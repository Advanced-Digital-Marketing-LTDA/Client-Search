import adapter from '@sveltejs/adapter-node';
import { sveltekit, type Config } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';

/**
 * The content security policy. SvelteKit adds a nonce or hash for each script and style it writes into a page. The style
 * attribute hashes are for `display: contents` in src/app.html and for the route announcer SvelteKit's root component
 * adds; the end-to-end tests fail on any blocked style, so a SvelteKit update that changes it shows up there. The
 * authenticator QR code is a data: image.
 */
const csp: Config['csp'] = {
  mode: 'auto',
  directives: {
    'default-src': ['self'],
    'script-src': ['self'],
    'style-src': ['self'],
    'style-src-attr': ['unsafe-hashes', 'sha256-tcbDxjMo+xKqM21aCGYbs/QAJqB7yUXC06oPWDapBgc=', 'sha256-S8qMpvofolR8Mpjy4kQvEm7m1q8clzU4dfDH0AmvZjo='],
    'img-src': ['self', 'data:'],
    'font-src': ['self'],
    'connect-src': ['self'],
    'manifest-src': ['self'],
    'worker-src': ['self'],
    // A form that buys or manages a plan is answered with a redirect to Stripe's pages.
    'form-action': ['self', 'https://checkout.stripe.com', 'https://billing.stripe.com'],
    'frame-ancestors': ['none'],
    'base-uri': ['none'],
    'object-src': ['none']
  }
};

// The page that turns on notifications registers the service worker, so no other visitor's browser runs one.
export default defineConfig({
  plugins: [sveltekit({ adapter: adapter(), csp, serviceWorker: { register: false } })],
  test: {
    environment: 'node',
    globalSetup: ['src/lib/server/testing/global-setup.ts'],
    include: ['src/**/*.test.ts', 'scripts/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/.stryker-tmp/**']
  }
});
