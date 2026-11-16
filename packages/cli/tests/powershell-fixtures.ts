import {
	expect,
	test,
} from 'bun:test';
import { integrationTestTimeoutMs } from './process.ts';
import {
	createShellFixture,
	shellEnvironment,
} from './shell-fixtures.ts';

export const registerPowerShellTests = (shell: 'pwsh' | 'powershell') => {
	const { runCommand } = createShellFixture();
	const path = Bun.which(shell);
	test.concurrent.skipIf(process.platform !== 'win32' || !path).each([
		['Write-Output "Hello"', 'Hello'],
		['-NoProfile -ExecutionPolicy Bypass Write-Output "Hello"', 'Hello'],
		// Fixed PowerShell command fixture, independently executable by the actual shell.
		['-NoProfile -EncodedCommand VwByAGkAdABlAC0ATwB1AHQAcAB1AHQAIAAiAEgAZQBsAGwAbwAiAA==', 'Hello'],
		['-encodedcommand VwByAGkAdABlAC0ATwB1AHQAcAB1AHQAIAAiAEgAZQBsAGwAbwAiAA==', 'Hello'],
		['Write-Output "my -EncodedCommand string"', 'my -EncodedCommand string'],
		['Write-Output \'C:\\projects\\my-encodedcommand-test\\run.ps1\'', 'C:\\projects\\my-encodedcommand-test\\run.ps1'],
		['Write-Output \'Line 1\'\n  Write-Output \'Line 2\'', 'Line 1\n'],
		['-NoProfile -ExecutionPolicy Bypass Write-Output \'Line 1\'\n  Write-Output \'Line 2\'', 'Line 1\n'],
	])(
		`Executes %s through ${shell} without changing its meaning`,
		async (command, expected) => {
			if (!path) throw new Error('Expected PowerShell');
			const result = await runCommand(command.startsWith('-NoProfile') ? command : '-NoProfile ' + command, shellEnvironment(shell, path));
			expect(result.code, result.stderr).toBe(0);
			expect(result.stdout.replaceAll('\r\n', '\n')).toContain(expected);
			if (command.includes('Line 2')) expect(result.stdout).toContain('Line 2');
		},
		integrationTestTimeoutMs,
	);
};
