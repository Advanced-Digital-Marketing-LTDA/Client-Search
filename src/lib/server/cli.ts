import type { Logger } from 'pino';

/** Runs a command-line task, logs how it ended and exits 0 on success or 1 on any failure, after flushing the log. */
export async function runCommand(logger: Logger, name: string, task: () => Promise<void>, exit: (code: number) => void = code => process.exit(code)): Promise<void> {
  logger.info({ command: name }, 'Command started');
  try {
    await task();
    logger.info({ command: name }, 'Command finished');
    logger.flush(() => exit(0));
  } catch (err) {
    logger.fatal({ err, command: name }, 'Command failed');
    logger.flush(() => exit(1));
  }
}
