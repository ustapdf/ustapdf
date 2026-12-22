import { defineConfig } from 'vite';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

/** The build shown under Help > About: "319 (a1b2c3d, 2026-12-22)": commit count, commit, commit date; "+" = local changes. */
function buildLabel(): string {
  const git = (...a: string[]) => execFileSync('git', a, { cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    const at = git('log', '-1', '--format=%h, %cs').replace(',', (git('status', '--porcelain', '-uno') ? '+' : '') + ',');
    // a shallow clone (CI) cannot count its commits
    return git('rev-parse', '--is-shallow-repository') === 'true' ? at : `${git('rev-list', '--count', 'HEAD')} (${at})`;
  } catch { return ''; } // no git (Docker build)
}

export default defineConfig({
  base: './',
  define: { __APP_VERSION__: JSON.stringify(pkg.version), __APP_BUILD__: JSON.stringify(buildLabel()) },
  build: { target: 'es2022', chunkSizeWarningLimit: 4000, sourcemap: false },
  server: { port: 5173 },
  optimizeDeps: { exclude: ['@ustapdf/core'] },
});
