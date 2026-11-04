import {
	expect, test,
} from 'bun:test';
import { deepMergeDefined } from '@package-pal/util';

test('Merges nested overrides without mutating either input', () => {
	const defaults = { nested: {
		value: 1,
		keep: true,
	} };
	Object.freeze(defaults.nested);
	Object.freeze(defaults);
	const overrides = { nested: {
		value: 2,
		keep: undefined,
	} };
	expect(deepMergeDefined(defaults, overrides)).toEqual({ nested: {
		value: 2,
		keep: true,
	} });
	expect(defaults.nested.value).toBe(1);
	expect(overrides.nested.keep).toBeUndefined();
});
