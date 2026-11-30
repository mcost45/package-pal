import { mkdtempSync } from 'fs';
import { rm } from 'fs/promises';
import {
	delimiter,
	dirname,
	join,
	resolve,
	sep,
} from 'path';
import { setTimeout as delay } from 'timers/promises';
import {
	runProcess,
	startProcess,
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

// Each concurrent case owns its workspace and cleans it up even if setup fails.
export const withWorkspace = async (run: (root: string) => Promise<void>) => {
	const root = createWorkspace();
	try {
		await run(root);
	} finally {
		await removeWorkspace(root);
	}
};

// Use cmd/sh for general CLI fixtures so installed shells and user profiles do
// not affect startup cost or command syntax. shell.test.ts covers each shell.
const dotnet = Bun.which('dotnet');
export const cliEnvironment: Record<string, string | undefined> = {
	BASH_VERSION: undefined,
	ZSH_VERSION: undefined,
	FISH_VERSION: undefined,
	MSYSTEM: undefined,
	MINGW_PREFIX: undefined,
	...(process.platform === 'win32'
		? { PATH: [
				dirname(process.execPath),
				...(dotnet ? [dirname(dotnet)] : []),
				join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'),
			].join(delimiter) }
		: { SHELL: '/bin/sh' }),
};

export const bunCommand = (...args: string[]) => {
	const command = [process.execPath, ...args].map(arg => '"' + arg + '"').join(' ');
	return process.platform === 'win32' ? '"' + command + '"' : command;
};

export const writePackage = (
	root: string,
	name: string,
	version = '1.0.0',
	dependencies: Record<string, string> = {},
) => Bun.write(join(
	root,
	name,
	'package.json',
), JSON.stringify({
	name,
	version,
	dependencies,
}));

export const startCli = (
	root: string,
	args: string[],
	env: Record<string, string | undefined> = {},
) => startProcess([
	process.execPath,
	resolve(import.meta.dirname, '../src/index.ts'),
	...args,
], {
	cwd: root,
	env: {
		...cliEnvironment,
		...env,
	},
});

// Exercise real Clack key handling in an isolated child without requiring a PTY.
export const startInteractiveCli = (
	root: string,
	args: string[],
	env: Record<string, string | undefined> = {},
) => startProcess([
	process.execPath,
	'--preload',
	join(import.meta.dirname, 'terminal-fixture.ts'),
	resolve(import.meta.dirname, '../src/index.ts'),
	...args,
], {
	cwd: root,
	stdin: 'pipe',
	env: {
		...cliEnvironment,
		CI: 'false',
		WT_SESSION: 'ppal-test',
		...env,
	},
});

export const runCli = async (
	root: string,
	args: string[],
	env?: Record<string, string | undefined>,
) => runProcess([
	process.execPath,
	resolve(import.meta.dirname, '../src/index.ts'),
	...args,
], {
	cwd: root,
	env: {
		...cliEnvironment,
		...env,
	},
});
