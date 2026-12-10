import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isSurrogateKeysSwitchOn,
  resetPurgeModeWarningsForTests,
  resolvePurgeMode,
} from '../../src/edge/purge-mode.js';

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

  it('defaults to keys when unset or blank', () => {
    expect(resolvePurgeMode(undefined, true)).toBe('keys');
    expect(resolvePurgeMode('', true)).toBe('keys');
    expect(resolvePurgeMode('  ', true)).toBe('keys');
    expect(warn).not.toHaveBeenCalled();
  });

  it('defaults to paths, without a warning, when surrogate keys are off', () => {
    expect(resolvePurgeMode(undefined, false)).toBe('paths');
    expect(resolvePurgeMode('', false)).toBe('paths');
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
    expect(String(warn.mock.calls[0][0])).toContain('CACHE_SURROGATE_KEYS=off');
  });

  it('leaves paths and both alone when surrogate keys are off', () => {
    expect(resolvePurgeMode('paths', false)).toBe('paths');
    expect(resolvePurgeMode('both', false)).toBe('both');
    expect(warn).not.toHaveBeenCalled();
  });

  it('uses the default, warning once per value, for an unknown value', () => {
    expect(resolvePurgeMode('tags', true)).toBe('keys');
    expect(resolvePurgeMode('tags', true)).toBe('keys');
    expect(resolvePurgeMode('key', true)).toBe('keys');
    expect(resolvePurgeMode('key', false)).toBe('paths');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0][0])).toContain('"tags"');
  });

  it('reads CACHE_PURGE_MODE and CACHE_SURROGATE_KEYS by default', () => {
    vi.stubEnv('CACHE_PURGE_MODE', 'keys');
    vi.stubEnv('CACHE_SURROGATE_KEYS', 'on');
    expect(resolvePurgeMode()).toBe('keys');
    vi.stubEnv('CACHE_SURROGATE_KEYS', 'off');
    expect(resolvePurgeMode()).toBe('both');
    vi.stubEnv('CACHE_PURGE_MODE', undefined);
    vi.stubEnv('CACHE_SURROGATE_KEYS', undefined);
    expect(resolvePurgeMode()).toBe('keys');
  });
});

describe('isSurrogateKeysSwitchOn', () => {
  it('is on unless set to off, ignoring case and surrounding spaces', () => {
    expect(isSurrogateKeysSwitchOn(undefined)).toBe(true);
    expect(isSurrogateKeysSwitchOn('')).toBe(true);
    expect(isSurrogateKeysSwitchOn('on')).toBe(true);
    expect(isSurrogateKeysSwitchOn('off')).toBe(false);
    expect(isSurrogateKeysSwitchOn(' OFF ')).toBe(false);
  });
});
