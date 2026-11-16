import {
	expect,
	test,
} from 'bun:test';
import { normalisePath } from '@package-pal/util';

test.each([['path\\to\\file', 'path/to/file'], ['path/to/file', 'path/to/file']])('Normalizes %s to %s', (input, expected) => {
	expect(normalisePath(input)).toBe(expected);
});
