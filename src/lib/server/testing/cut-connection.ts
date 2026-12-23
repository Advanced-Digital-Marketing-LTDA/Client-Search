import { createServer, connect as dial, type AddressInfo, type Socket } from 'node:net';
import { inject } from 'vitest';
import { connect, type Connection } from '../db/client.js';
import { captureLogs } from './log-capture.js';

/**
 * A pool that reaches the test database through a TCP relay, which cuts the connection when the database confirms the
 * first commit after a statement that holds `statement`: the change is stored, and the app never hears of it.
 */
export async function connectionCutAfter(statement: string): Promise<Connection & { close: () => Promise<void> }> {
  const target = new URL(inject('databaseUrl'));
  const sockets = new Set<Socket>();
  let cut = false;
  const relay = createServer(client => {
    let armed = false;
    const server = dial(Number(target.port || 5432), target.hostname);
    for (const socket of [client, server]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
    }
    client.on('close', () => server.destroy());
    server.on('close', () => client.destroy());
    client.on('data', data => {
      armed ||= data.includes(statement);
      server.write(data);
    });
    server.on('data', data => {
      if (armed && !cut && data.includes('COMMIT\0')) {
        cut = true;
        client.destroy();
      } else client.write(data);
    });
  });
  await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve));
  const url = new URL(target);
  url.hostname = '127.0.0.1';
  url.port = String((relay.address() as AddressInfo).port);
  const connection = connect(url.href, captureLogs().logger, { applicationName: 'clientsearch-test-cut', max: 2 });
  return {
    ...connection,
    close: async () => {
      await connection.pool.end();
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => relay.close(resolve));
    }
  };
}
