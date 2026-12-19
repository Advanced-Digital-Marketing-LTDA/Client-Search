import { describe, expect, it, vi } from 'vitest';
import { runCommand } from './cli.js';
import { captureLogs } from './testing/log-capture.js';

describe('runCommand', () => {
  it('logs start and finish and exits 0 when the task succeeds', async () => {
    const capture = captureLogs('migrate');
    const exits: number[] = [];
    await runCommand(capture.logger, 'migrate', async () => {}, code => exits.push(code));
    expect(exits).toEqual([0]);
    expect(capture.lines()).toMatchObject([
      { level: 30, command: 'migrate', msg: 'Command started' },
      { level: 30, command: 'migrate', msg: 'Command finished' }
    ]);
  });

  it('logs the failure as fatal with its error and exits 1 when the task fails', async () => {
    const capture = captureLogs('migrate');
    const exits: number[] = [];
    await runCommand(capture.logger, 'migrate', async () => { throw new Error('relation already exists'); }, code => exits.push(code));
    expect(exits).toEqual([1]);
    expect(capture.lines()).toMatchObject([
      { msg: 'Command started' },
      { level: 60, command: 'migrate', msg: 'Command failed', err: { message: 'relation already exists' } }
    ]);
  });

  it('never logs the password of a connection URL in a failure', async () => {
    const capture = captureLogs('migrate');
    await runCommand(capture.logger, 'migrate', async () => { throw new Error('could not connect to postgres://owner:Sup3rSecretValue@db:5432/cs'); }, () => {});
    expect(capture.raw()).toContain('postgres://owner:[redacted]@db:5432/cs');
    expect(capture.raw()).not.toContain('Sup3rSecretValue');
  });

  it('exits the real process when no exit function is given', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      await runCommand(captureLogs('migrate').logger, 'migrate', async () => {});
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      exit.mockRestore();
    }
  });
});
