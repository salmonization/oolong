import path from 'node:path';
import {
  cloudflareTest,
  readD1Migrations,
} from '@cloudflare/vitest-pool-workers';
import {defineConfig} from 'vitest/config';

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, 'migrations');
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      // wrangler.toml loads templates/*.yaml as text; do the same here.
      {
        name: 'yaml-as-text',
        transform(code: string, id: string) {
          return id.endsWith('.yaml')
            ? `export default ${JSON.stringify(code)};`
            : undefined;
        },
      },
      cloudflareTest({
        main: './src/index.ts',
        miniflare: {
          compatibilityDate: '2025-01-01',
          d1Databases: ['DB'],
          bindings: {
            SITE_NAME: 'oolong',
            MAIL_FROM: 'oolong <noreply@example.com>',
            SOURCE_URL: 'https://github.com/salmonization/oolong',
            ENCRYPTION_KEY: 'test-encryption-key-for-vitest',
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      setupFiles: ['./test/apply-migrations.ts'],
    },
  };
});
