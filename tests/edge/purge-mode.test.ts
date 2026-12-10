import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetPurgeModeWarningsForTests, resolvePurgeMode } from '../../src/edge/purge-mode.js';

describe('resolvePurgeMode', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetPurgeModeWarningsForTests();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    vi.unstubAllEnvs();
  });

  it('defaults to paths when unset or blank', () => {
    expect(resolvePurgeMode(undefined, true)).toBe('paths');
    expect(resolvePurgeMode('', true)).toBe('paths');
    expect(resolvePurgeMode('  ', true)).toBe('paths');
    expect(warn).not.toHaveBeenCalled();
  });

  it('accepts each mode, ignoring case and surrounding spaces', () => {
    expect(resolvePurgeMode('paths', true)).toBe('paths');
    expect(resolvePurgeMode('both', true)).toBe('both');
    expect(resolvePurgeMode('keys', true)).toBe('keys');
    expect(resolvePurgeMode(' KEYS ', true)).toBe('keys');
    expect(warn).not.toHaveBeenCalled();
  });

  it('uses both, warning once, for keys when surrogate keys are off', () => {
    expect(resolvePurgeMode('keys', false)).toBe('both');
    expect(resolvePurgeMode('keys', false)).toBe('both');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('CACHE_SURROGATE_KEYS=on');
  });

  it('leaves paths and both alone when surrogate keys are off', () => {
    expect(resolvePurgeMode('paths', false)).toBe('paths');
    expect(resolvePurgeMode('both', false)).toBe('both');
    expect(warn).not.toHaveBeenCalled();
  });

  it('uses paths, warning once per value, for an unknown value', () => {
    expect(resolvePurgeMode('tags', true)).toBe('paths');
    expect(resolvePurgeMode('tags', true)).toBe('paths');
    expect(resolvePurgeMode('key', true)).toBe('paths');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0][0])).toContain('"tags"');
  });

  it('reads CACHE_PURGE_MODE and CACHE_SURROGATE_KEYS by default', () => {
    vi.stubEnv('CACHE_PURGE_MODE', 'keys');
    vi.stubEnv('CACHE_SURROGATE_KEYS', 'on');
    expect(resolvePurgeMode()).toBe('keys');
    vi.stubEnv('CACHE_SURROGATE_KEYS', 'off');
    expect(resolvePurgeMode()).toBe('both');
  });
});
