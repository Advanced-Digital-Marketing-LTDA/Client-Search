import { eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Queryable } from '../db/client.js';
import { workspaces } from '../db/schema.js';
import type { KeySource } from '../providers/registry.js';

/** The Claude models a workspace can pick, by the id the API takes. */
export const MODELS = { 'claude-haiku-5-5': 'Claude Haiku 5.5', 'claude-sonnet-5-6': 'Claude Sonnet 5.6', 'claude-opus-5-6': 'Claude Opus 5.6', 'claude-fable-5-2': 'Claude Fable 5.2' } as const;
export type ModelId = keyof typeof MODELS;
export const modelName = (model: ModelId): string => MODELS[model];
/** How hard Claude can be asked to think, lightest first. The API's two higher efforts can take longer than a call may. */
export const EFFORTS = { low: 'Low', medium: 'Medium', high: 'High' } as const;
export type Effort = keyof typeof EFFORTS;

/** The model asked, and how hard it thinks. */
export interface ModelChoice {
  model: ModelId;
  effort: Effort;
}

/** What each kind of work is asked of. */
export interface ClaudeModels {
  /** Scoring finds and picking ordinary posts. */
  reading: ModelChoice;
  /** Drafting searches and writing reply ideas. */
  writing: ModelChoice;
}

/** What the app's own key always uses, and a workspace's until its owner picks. */
export const STANDARD_MODELS: ClaudeModels = { reading: { model: 'claude-haiku-5-5', effort: 'low' }, writing: { model: 'claude-sonnet-5-6', effort: 'low' } };

/** The models to use on a key: the ones picked count on the workspace's own only. */
export const modelsOn = (source: KeySource, picked: ClaudeModels | null): ClaudeModels => (source === 'app' ? STANDARD_MODELS : (picked ?? STANDARD_MODELS));

/** The models a workspace uses on a key. Throws, after logging, when the workspace does not exist. */
export async function modelsOf(db: Queryable, logger: Logger, workspaceId: string, source: KeySource): Promise<ClaudeModels> {
  const [row] = await db.select({ picked: workspaces.claudeModels }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!row) {
    logger.error({ workspaceId }, 'Claude’s models not read: no such workspace');
    throw new Error(`Workspace ${workspaceId} does not exist`);
  }
  const models = modelsOn(source, row.picked);
  logger.debug({ workspaceId, source, ...models }, 'Claude’s models read');
  return models;
}

/** Keeps the models a workspace's owner picked. They count from the next call on. Throws, after logging, when the workspace does not exist. */
export async function saveModels(db: Queryable, logger: Logger, workspaceId: string, models: ClaudeModels): Promise<void> {
  const saved = await db.update(workspaces).set({ claudeModels: models }).where(eq(workspaces.id, workspaceId)).returning({ id: workspaces.id });
  if (saved.length === 0) {
    logger.error({ workspaceId }, 'Claude’s models not saved: no such workspace');
    throw new Error(`Workspace ${workspaceId} does not exist`);
  }
  logger.debug({ workspaceId, ...models }, 'Claude’s models saved');
}
