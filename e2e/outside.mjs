// Preloaded into the app under test, whose calls to Perplexity, Claude, Telegram and Stripe it sends to the suite's local stand-in.
const port = Number(process.env.E2E_OUTSIDE_PORT);
if (!Number.isInteger(port) || port <= 0) throw new Error('Set E2E_OUTSIDE_PORT to the port the suite’s stand-in for the outside services listens on, for example 2526');
const standIn = `http://127.0.0.1:${port}`;
const outside = new Map([
  ['https://api.perplexity.ai', '/perplexity'],
  ['https://api.anthropic.com', ''],
  ['https://api.telegram.org', '/telegram'],
  ['https://api.stripe.com', '/stripe']
]);

const send = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const path = outside.get(url.origin);
  return path === undefined ? send(input, init) : send(new URL(`${path}${url.pathname}${url.search}`, standIn), init);
};
