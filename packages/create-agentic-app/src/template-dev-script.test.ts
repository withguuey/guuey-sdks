// The scaffold's `pnpm dev` prints its processes' output with ONE prefix per line, however the output arrives.
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CORE = join(import.meta.dirname, '..', 'templates-src', 'core');

describe.skipIf(process.platform === 'win32')('the scaffolded dev script', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'caa-dev-script-'));
    mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true });
    cpSync(join(CORE, 'scripts', 'dev.mjs'), join(dir, 'scripts', 'dev.mjs'));
    // The model-key check has its own tests, and needs the project's installed @guuey/config.
    writeFileSync(
      join(dir, 'scripts', 'lib', 'model-key.mjs'),
      'export const devPreflight = async () => ({ proceed: true });\nexport const isInteractiveTerminal = () => false;\n',
    );
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(join(dir, 'guuey.worker.js'), '');
    // A pnpm that talks in pieces, then ends with an error, which ends the script.
    writeFileSync(
      join(dir, 'pnpm'),
      '#!/bin/sh\ncase "$*" in\n*tsup*) printf "one\\ntwo\\n"; printf "thr"; sleep 0.3; printf "ee\\n"; sleep 1; exit 1;;\n*) sleep 5;;\nesac\n',
    );
    chmodSync(join(dir, 'pnpm'), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('one prefix per line, none left over, and a line that arrives in two pieces stays one', { timeout: 30_000 }, () => {
    const run = spawnSync(process.execPath, ['scripts/dev.mjs'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 15_000,
      env: { PATH: `${dir}:/usr/bin:/bin` },
    });
    const worker = run.stdout.split('\n').filter((line) => line.includes('[worker]'));
    expect(worker, run.stderr).toEqual(['[worker] one', '[worker] two', '[worker] three']);
    expect(run.stdout).toContain('worker exited (1)');
  });
});
