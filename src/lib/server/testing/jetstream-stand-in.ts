import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';

export interface StandInConnection {
  query: URLSearchParams;
  protocol: string;
  /** Sends a frame: a string as text, a Buffer as binary, anything else as JSON text. */
  send: (frame: unknown) => void;
  close: (code: number) => void;
  /** Resolves with the code and reason once the listener closes or the connection drops. */
  closed: Promise<{ code: number; reason: string }>;
}

export interface JetstreamStandIn {
  endpoint: string;
  /** Resolves with the next connection the listener opens. */
  connection: () => Promise<StandInConnection>;
  /** Refuses the next upgrade with this status, before any WebSocket opens. */
  refuseNext: (status: number) => void;
  /** Leaves the next upgrade unanswered, so its WebSocket never opens. */
  holdNext: () => void;
  connections: () => number;
  close: () => Promise<void>;
}

/** A real WebSocket server on this machine that stands in for Jetstream: tests send its frames and close its connections. */
export async function startJetstreamStandIn(): Promise<JetstreamStandIn> {
  const server = createServer((_request, response) => response.writeHead(426).end());
  const sockets = new WebSocketServer({ noServer: true });
  const waiting: ((connection: StandInConnection) => void)[] = [];
  const ready: StandInConnection[] = [];
  const refusals: (number | 'hold')[] = [];
  const held: Duplex[] = [];
  let opened = 0;
  server.on('upgrade', (request, socket, head) => {
    const refused = refusals.shift();
    if (refused === 'hold') {
      held.push(socket);
      return;
    }
    if (refused !== undefined) {
      socket.end(`HTTP/1.1 ${refused} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client: WebSocket) => {
      opened += 1;
      const closed = new Promise<{ code: number; reason: string }>(resolve => client.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
      const connection: StandInConnection = {
        query: new URL(request.url ?? '/', 'http://stand-in').searchParams,
        protocol: client.protocol,
        send: frame => client.send(typeof frame === 'string' || Buffer.isBuffer(frame) ? frame : JSON.stringify(frame)),
        close: code => client.close(code),
        closed
      };
      const next = waiting.shift();
      if (next) next(connection);
      else ready.push(connection);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `ws://127.0.0.1:${port}/xrpc/network.bsky.jetstream.subscribeEvents`,
    connection: () => {
      const first = ready.shift();
      return first ? Promise.resolve(first) : new Promise(resolve => waiting.push(resolve));
    },
    refuseNext: status => refusals.push(status),
    holdNext: () => refusals.push('hold'),
    connections: () => opened,
    close: async () => {
      for (const client of sockets.clients) client.terminate();
      for (const socket of held) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    }
  };
}
