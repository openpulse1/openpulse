import { defineConfig } from 'vitest/config';
import rootConfig from '../../../vitest.config';

/** Task 1 validation must not load development or production environment files. */
export default defineConfig({ ...rootConfig, envDir: false });
