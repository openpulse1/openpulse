import { defineConfig, configDefaults } from 'vitest/config';
import path from 'path';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    // azure/scheduler is a separate package with its own runner (node:test) and
    // its own tsconfig. Its specs are not vitest specs — collecting them here
    // fails outright, and dist-test/ is a build artifact that should never be
    // scanned at all.
    exclude: [...configDefaults.exclude, 'azure/**'],
  },
});
