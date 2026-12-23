// Puts TLS in front of the app under test, since Android takes an app's address only over HTTPS.
// node e2e/https-front.mjs <port> <the app's port>, in the folder of its https.key and https.crt
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { createServer } from 'node:tls';

const [port, appPort] = process.argv.slice(2);
createServer({ key: readFileSync('https.key'), cert: readFileSync('https.crt') }, caller => {
  const app = connect(Number(appPort), '127.0.0.1');
  // The caller sees the connection break, and this process stops with the cause.
  app.on('error', cause => {
    throw cause;
  });
  caller.on('error', cause => {
    console.error('The caller broke its connection off', cause);
    app.destroy();
  });
  caller.pipe(app).pipe(caller);
}).listen(Number(port), '127.0.0.1');
