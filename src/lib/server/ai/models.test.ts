import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { appConnection } from '../testing/database.js';
import { captureLogs } from '../testing/log-capture.js';
import { modelsOf, saveModels, STANDARD_MODELS } from './models.js';

const { db, pool } = appConnection();
afterAll(() => pool.end());

it('fails, logged, to read or keep the models of a workspace that is gone', async () => {
  const workspaceId = randomUUID();
  const logs = captureLogs();
  await expect(modelsOf(db, logs.logger, workspaceId, 'workspace')).rejects.toThrow(`Workspace ${workspaceId} does not exist`);
  await expect(saveModels(db, logs.logger, workspaceId, STANDARD_MODELS)).rejects.toThrow(`Workspace ${workspaceId} does not exist`);
  expect(logs.lines().filter(line => line.level === 50).map(line => line.msg)).toEqual(['Claude’s models not read: no such workspace', 'Claude’s models not saved: no such workspace']);
});
