import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { urlFor } from '../testing/global-setup.js';
import { captureLogs } from '../testing/log-capture.js';
import { withClient } from './client.js';
import { connectionConfig } from './config.js';
import { scramVerifier } from './scram.js';

const quiet = captureLogs('setup').logger;
const setupUrl = inject('setupDatabaseUrl');
const role = `cs_scram_${randomBytes(4).toString('hex')}`;
afterAll(() => withClient(setupUrl, quiet, admin => admin.query(`drop role if exists ${role}`)));

async function logsIn(password: string): Promise<boolean> {
  const client = new pg.Client(connectionConfig(urlFor(setupUrl, role, password, 'postgres')));
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end();
  }
}

describe('scramVerifier', () => {
  it('produces a verifier Postgres accepts for exactly that password', async () => {
    await withClient(setupUrl, quiet, admin => admin.query(`create role ${role} login password ${admin.escapeLiteral(scramVerifier('CorrectHorse0Battery0Staple'))}`));
    expect(await logsIn('CorrectHorse0Battery0Staple')).toBe(true);
    expect(await logsIn('CorrectHorse0Battery0Stapl')).toBe(false);
    const stored = await withClient(setupUrl, quiet, admin => admin.query<{ rolpassword: string }>('select rolpassword from pg_authid where rolname = $1', [role]));
    expect(stored.rows[0]?.rolpassword).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]{24}\$[A-Za-z0-9+/=]{44}:[A-Za-z0-9+/=]{44}$/);
  });

  it('is deterministic for a salt and differs with a new random salt', () => {
    const salt = Buffer.alloc(16, 7);
    expect(scramVerifier('pencil', salt)).toBe(scramVerifier('pencil', salt));
    expect(scramVerifier('pencil', salt)).not.toBe(scramVerifier('pencil2', salt));
    expect(scramVerifier('pencil')).not.toBe(scramVerifier('pencil'));
    expect(scramVerifier('pencil', salt, 8192)).toMatch(/^SCRAM-SHA-256\$8192:/);
  });
});
