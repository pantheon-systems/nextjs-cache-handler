import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { safeJoin } from '../../src/utils/path-safety.js';

const base = path.resolve('/tmp/cache-base');
const inside = (result: string) => result === base || result.startsWith(base + path.sep);

describe('safeJoin', () => {
  it('joins a normal filename onto the base', () => {
    expect(safeJoin(base, 'entry.json')).toBe(path.join(base, 'entry.json'));
  });

  it('joins multiple bare filename segments', () => {
    expect(safeJoin(base, 'a', 'b')).toBe(path.join(base, 'a', 'b'));
  });

  it('returns the base itself when no segments are given', () => {
    expect(safeJoin(base)).toBe(base);
  });

  it('strips directory components from a segment', () => {
    // basename keeps only the final component, so the result stays inside base.
    const result = safeJoin(base, 'sub/dir/entry.json');
    expect(result).toBe(path.join(base, 'entry.json'));
    expect(inside(result)).toBe(true);
  });

  // Traversal and degenerate inputs must stay inside the base and not throw.
  const hostile = ['..', '../..', '../../etc/passwd', 'a/..', '/', '', '.', '/etc/passwd', './', '../'];

  for (const seg of hostile) {
    it(`never escapes base and never throws for segment ${JSON.stringify(seg)}`, () => {
      let result!: string;
      expect(() => {
        result = safeJoin(base, seg);
      }).not.toThrow();
      expect(inside(result)).toBe(true);
      // The joined portion must not reintroduce a separator or a dot-only token.
      const appended = result.slice(base.length + path.sep.length);
      expect(appended).not.toContain(path.sep);
      expect(appended).not.toBe('.');
      expect(appended).not.toBe('..');
    });
  }

  it('produces distinct fallbacks for distinct degenerate segments', () => {
    // Different bad inputs must not map to the same file.
    expect(safeJoin(base, '/')).not.toBe(safeJoin(base, ''));
  });
});
