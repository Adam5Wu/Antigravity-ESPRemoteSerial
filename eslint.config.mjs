import { createPluginEslintConfig } from './shared/lint/eslint.config.mjs';

export default createPluginEslintConfig({
  nodeFiles: ['eslint.config.mjs', 'sidecars/**/*.mjs', 'tests/**/*.mjs'],
  browserFiles: ['sidecars/monitor/app.js', 'sidecars/monitor/ui/*.js'],
  ignores: ['**/node_modules/**', '**/dist/**', '**/shared/**'],
});
