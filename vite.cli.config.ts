import { defineConfig } from 'vite';

/** Builds the command-line tools (database setup, migrations, the server start, the retention sweep, the worker and the setup in Coolify) into build/cli, next to the web server. */
export default defineConfig({
  build: {
    ssr: true,
    target: 'node24',
    outDir: 'build/cli',
    emptyOutDir: true,
    rollupOptions: {
      input: { migrate: 'src/cli/migrate.ts', 'setup-database': 'src/cli/setup-database.ts', serve: 'src/cli/serve.ts', retention: 'src/cli/retention.ts', worker: 'src/cli/worker.ts', provision: 'src/cli/provision.ts' },
      output: { format: 'esm', entryFileNames: '[name].js' }
    }
  }
});
