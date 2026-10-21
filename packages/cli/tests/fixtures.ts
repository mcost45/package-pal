import { mkdtempSync } from 'fs';
import { rm } from 'fs/promises';
import {
	join, resolve, sep,
} from 'path';
import { setTimeout as delay } from 'timers/promises';
import {
	runProcess, startProcess,
} from './process.ts';

export const createWorkspace = () => mkdtempSync(join(import.meta.dirname, 'temp-cli-'));

export const removeWorkspace = async (root: string) => {
	if (!resolve(root).startsWith(resolve(import.meta.dirname) + sep))
		throw new Error('Unexpected fixture path');
	for (let attempt = 0; attempt <= 5; attempt++) {
		try {
			await rm(root, {
				recursive: true,
				force: true,
			});
			return;
		} catch (error) {
			if (attempt === 5 || !(error instanceof Error && 'code' in error
				&& [
					'EBUSY',
					'EPERM',
					'ENOTEMPTY',
				].includes(String(error.code)))) throw error;
		}
		// Windows may release handles shortly after process exit. Retry only an
		// actual transient cleanup failure, never use a delay to assume readiness.
		await delay(100 * (attempt + 1));
	}
};

export const writePackage = (
	root: string,
	name: string,
	version = '1.0.0',
	dependencies: Record<string, string> = {},
) => Bun.write(join(
	root, name, 'package.json',
),
JSON.stringify({
	name,
	version,
	dependencies,
}));

export const startCli = (
	root: string, args: string[], env: Record<string, string | undefined> = {},
) => startProcess([
	process.execPath,
	resolve(import.meta.dirname, '../src/index.ts'),
	...args,
], {
	cwd: root,
	env,
});

export const runCli = async (
	root: string, args: string[], env?: Record<string, string | undefined>,
) => runProcess([
	process.execPath,
	resolve(import.meta.dirname, '../src/index.ts'),
	...args,
], {
	cwd: root,
	...(env ? { env } : {}),
});
