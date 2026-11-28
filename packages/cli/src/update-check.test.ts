/**
 * The update notice never reaches stdout (a command's output), and is skipped
 * for machine output: `--json`, `--format json`, `--format=json`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isMachineOutput, printUpdateNotice } from './update-check.js';

describe('printUpdateNotice', () => {
  afterEach(() => vi.restoreAllMocks());

  it('writes to stderr only', () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    printUpdateNotice('9.9.9', '0.1.0');
    expect(out).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledTimes(2);
    expect(err.mock.calls[0]?.[0]).toContain('Update available: 0.1.0 → 9.9.9');
  });
});

describe('isMachineOutput', () => {
  it.each([
    [['node', 'cli', 'apps', 'get', '--json']],
    [['node', 'cli', 'usage', 'export', '--format', 'json']],
    [['node', 'cli', 'usage', 'export', '--format=json']],
  ])('is machine output: %j', (argv) => {
    expect(isMachineOutput(argv)).toBe(true);
  });

  it.each([
    [['node', 'cli', 'apps', 'list']],
    [['node', 'cli', 'usage', 'export', '--format', 'csv']],
    [['node', 'cli', 'usage', 'export', '--format']],
    [['node', 'cli', 'deploy', 'json']],
  ])('is not machine output: %j', (argv) => {
    expect(isMachineOutput(argv)).toBe(false);
  });
});
