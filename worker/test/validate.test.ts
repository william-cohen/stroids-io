import { expect, it } from 'vitest';
import { DEFAULT_NAME, sanitizeName } from '../src/validate';

it('sanitizeName drops control characters, trims and caps at 16 code points', () => {
    expect(sanitizeName('  Ada\u0000\u0007 ')).toBe('Ada');
    expect(sanitizeName('🚀'.repeat(20))).toBe('🚀'.repeat(16));
    expect(sanitizeName('\n\t')).toBe(DEFAULT_NAME);
    expect(sanitizeName(42)).toBe(DEFAULT_NAME);
});

it('sanitizeName drops invisible format characters', () => {
    // Zero-width space, right-to-left override, BOM.
    expect(sanitizeName('A\u200Bd\u202Ea\uFEFF')).toBe('Ada');
    expect(sanitizeName('\u200B\u200D')).toBe(DEFAULT_NAME);
});
