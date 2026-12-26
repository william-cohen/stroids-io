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

it('sanitizeName takes a leading [bot] or [ace] off, so a person cannot pass as a bot', () => {
    expect(sanitizeName('[bot] Vega')).toBe('Vega');
    expect(sanitizeName('[BOT]Vega')).toBe('Vega');
    expect(sanitizeName('  [ace]  Vega')).toBe('Vega');
    expect(sanitizeName('[ bot ] [ace] Vega')).toBe('Vega');
    // A tag hidden behind invisible characters is still a tag.
    expect(sanitizeName('\u200B[bot]\u200B Vega')).toBe('Vega');
    // Only a leading tag, and only those two words.
    expect(sanitizeName('Vega [bot]')).toBe('Vega [bot]');
    expect(sanitizeName('[team] Vega')).toBe('[team] Vega');
    // Nothing left is the default name.
    expect(sanitizeName('[bot]')).toBe(DEFAULT_NAME);
    expect(sanitizeName('[bot] [ace]   ')).toBe(DEFAULT_NAME);
});

it('sanitizeName counts code points and keeps other scripts and emoji whole', () => {
    expect(sanitizeName('Ünïcödé 名前 Мир')).toBe('Ünïcödé 名前 Мир');
    expect(sanitizeName('🚀🛸'.repeat(10))).toBe('🚀🛸'.repeat(8));
    expect(Array.from(sanitizeName('x'.repeat(40))).length).toBe(16);
});
