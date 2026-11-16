import { join } from 'path';
import {
	expect,
	test,
} from 'bun:test';
import {
	bunCommand,
	cliEnvironment,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';
import {
	createShellFixture,
	shellEnvironment,
} from './shell-fixtures.ts';

const fixture = createShellFixture();
const { runCommand } = fixture;

for (const shell of [
	'bash',
	'zsh',
	'fish',
	'sh',
	'cmd',
	'pwsh',
	'powershell',
]) {
	const path = Bun.which(shell);
	const supported
		= path !== null
			&& (process.platform === 'win32'
				? shell !== 'sh'
				: ![
						'cmd',
						'pwsh',
						'powershell',
					].includes(shell));
	test.concurrent.skipIf(!supported)(
		`Runs a caller's command through ${shell}`,
		async () => {
			if (!path) throw new Error('Expected an installed shell');
			const result = await runCommand(['pwsh', 'powershell'].includes(shell)
				? '-NoProfile Write-Output SHELL_COMMAND_OK'
				: 'echo SHELL_COMMAND_OK', shellEnvironment(shell, path));
			expect(result.code, result.stderr).toBe(0);
			expect(result.stdout).toContain('SHELL_COMMAND_OK');
		},
		integrationTestTimeoutMs,
	);
}

test.concurrent(
	'Makes package environment variables available to the executed command',
	async () => {
		const command = bunCommand('print env.ts');
		const result = await runCommand(command, cliEnvironment);
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout).toContain('PACKAGE_ENV:shell-package:' + join(fixture.root, 'shell-package'));
	},
	integrationTestTimeoutMs,
);
