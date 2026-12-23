// Puts HTTPS in front of the app under test, since Android takes an app's address only over HTTPS.
// node e2e/https-front.mjs <port> <the app's port> <key file> <certificate file>
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';

const [port, appPort, key, cert] = process.argv.slice(2);
createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (incoming, answer) => {
  const { method, url: path, headers } = incoming;
  const onward = request({ host: '127.0.0.1', port: appPort, method, path, headers }, from => {
    answer.writeHead(from.statusCode, from.headers);
    from.pipe(answer);
  });
  // The caller sees the connection break, and this process stops with the cause.
  onward.on('error', cause => {
    throw cause;
  });
  incoming.pipe(onward);
}).listen(Number(port), '127.0.0.1');
