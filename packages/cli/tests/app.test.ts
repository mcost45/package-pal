import { assertDefined } from '@package-pal/util';
import {
	expect,
	test,
} from 'bun:test';
import packageJson from '../package.json';
import { runCli as runCliProcess } from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

const runCli = async (args: readonly string[]) => {
	const {
		code,
		stdout,
		stderr,
	} = await runCliProcess(import.meta.dirname, [...args]);
	expect(stderr).toBe('');
	expect(code).toBe(0);
	return stdout;
};

test.concurrent.each([
	{ args: [] },
	{ args: ['--help'] },
	{ args: ['-h'] },
])(
	'Prints root help for %j',
	async ({ args }) => {
		const stdout = await runCli(args);
		expect(stdout).toContain('Use PackagePal to manage monorepo dependencies');
		expect(stdout).toContain('check-circular');
		expect(stdout).toContain('--help');
		expect(stdout).toContain('--version');
		expect(stdout).not.toContain('--help-all');
	},
	integrationTestTimeoutMs,
);

test.concurrent.each([
	'--help-all',
	'--helpAll',
	'-H',
])(
	'Prints hidden flags with %s',
	async (flag) => {
		const stdout = await runCli([flag]);
		expect(stdout).toContain('Use PackagePal to manage monorepo dependencies');
		expect(stdout).toContain('--help-all');
		expect(stdout).toContain('--version');
	},
	integrationTestTimeoutMs,
);

test.concurrent.each(['--help', '--help-all'])(
	'Prints subcommand help with %s without executing it',
	async (flag) => {
		const stdout = await runCli(['for-each', flag]);
		expect(stdout).toContain('ppal for-each');
		expect(stdout).toContain('--concurrency');
	},
	integrationTestTimeoutMs,
);

test.concurrent.each(['--version', '-v'])(
	'Prints the CLI binary version with %s',
	async (flag) => {
		const stdout = await runCli([flag]);
		expect(stdout.trim()).toBe(assertDefined(Object.values(packageJson.optionalDependencies)[0]));
	},
	integrationTestTimeoutMs,
);
