import { resolve } from 'path';
import { assertDefined } from '@package-pal/util';
import {
	expect, test,
} from 'bun:test';
import packageJson from '../package.json';

const runCli = async (args: readonly string[]) => {
	const child = Bun.spawn([
		process.execPath,
		resolve(import.meta.dirname, '../src/index.ts'),
		...args,
	], {
		cwd: import.meta.dirname,
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [
		code,
		stdout,
		stderr,
	] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(stderr).toBe('');
	expect(code).toBe(0);
	return stdout;
};

test.each([
	{ args: [] },
	{ args: ['--help'] },
	{ args: ['-h'] },
])('Prints root help for %j', async ({ args }) => {
	const stdout = await runCli(args);
	expect(stdout).toContain('Use PackagePal to manage monorepo dependencies');
	expect(stdout).toContain('check-circular');
	expect(stdout).toContain('--help');
	expect(stdout).toContain('--version');
	expect(stdout).not.toContain('--help-all');
});

test.each([
	'--help-all',
	'--helpAll',
	'-H',
])('Prints hidden flags with %s', async (flag) => {
	const stdout = await runCli([flag]);
	expect(stdout).toContain('Use PackagePal to manage monorepo dependencies');
	expect(stdout).toContain('--help-all');
	expect(stdout).toContain('--version');
});

test.each(['--help', '--help-all'])('Prints subcommand help with %s without executing it', async (flag) => {
	const stdout = await runCli(['for-each', flag]);
	expect(stdout).toContain('ppal for-each');
	expect(stdout).toContain('--concurrency');
});

test.each(['--version', '-v'])('Prints the CLI binary version with %s', async (flag) => {
	const stdout = await runCli([flag]);
	expect(stdout.trim()).toBe(assertDefined(Object.values(packageJson.optionalDependencies)[0]));
});
