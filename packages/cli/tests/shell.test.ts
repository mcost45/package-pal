import {
	dirname, join, resolve,
} from 'path';
import { pathToFileURL } from 'url';
import {
	afterAll, beforeAll, expect, test,
} from 'bun:test';
import {
	createWorkspace, removeWorkspace, writePackage,
} from './fixtures.ts';
import {
	integrationTestTimeoutMs, runProcess,
} from './process.ts';

const root = createWorkspace();
beforeAll(async () => {
	await writePackage(root, 'shell-package');
	await Bun.write(join(root, 'shell-package/print-env.ts'),
		'console.log("PACKAGE_ENV:" + process.env.PP_PACKAGE_NAME + ":" + process.env.PP_PACKAGE_DIR);');
	await Bun.write(join(root, 'ppal.config.ts'), 'export default { logLevel: "silent" };');
	await Bun.write(join(root, 'shell-runner.ts'),
		`
import { readPackagePalConfig, getPackageGraphs, getPackageOrder, forEachPackage } from ${JSON.stringify(pathToFileURL(resolve(import.meta.dirname, '../../core/src/index.ts')).href)};
import { join } from 'path';
const { config } = await readPackagePalConfig({ overrideConfigPath: join(import.meta.dirname, 'ppal.config.ts') });
const packageData = [{ name: 'shell-package', dir: join(import.meta.dirname, 'shell-package'), path: join(import.meta.dirname, 'shell-package/package.json'), rawContent: '' }];
const packageGraphs = getPackageGraphs({ config, packageData });
const packageOrder = getPackageOrder({ config, packageGraphs });
await forEachPackage({ config, packageGraphs, packageOrder, getCommand: () => process.argv[2] });
`);
});
afterAll(() => removeWorkspace(root));

const runCommand = (command: string, env: Record<string, string | undefined> = {}) => runProcess([
	process.execPath,
	join(root, 'shell-runner.ts'),
	command,
], {
	cwd: root,
	env,
});

const shellEnvironment = (shell: string, path: string) => ({
	PATH: dirname(path),
	BASH_VERSION: shell === 'bash' ? 'fixture' : undefined,
	ZSH_VERSION: shell === 'zsh' ? 'fixture' : undefined,
	FISH_VERSION: shell === 'fish' ? 'fixture' : undefined,
	MSYSTEM: undefined,
	MINGW_PREFIX: undefined,
	SHELL: path,
});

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
		`Runs a caller's command through ${shell}`, async () => {
			if (!path) throw new Error('Expected an installed shell');
			const result = await runCommand(['pwsh', 'powershell'].includes(shell)
				? '-NoProfile Write-Output SHELL_COMMAND_OK'
				: 'echo SHELL_COMMAND_OK',
			shellEnvironment(shell, path));
			expect(result.code, result.stderr).toBe(0);
			expect(result.stdout).toContain('SHELL_COMMAND_OK');
		}, integrationTestTimeoutMs,
	);
}

for (const shell of ['pwsh', 'powershell']) {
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
		`Executes %s through ${shell} without changing its meaning`, async (command, expected) => {
			if (!path) throw new Error('Expected PowerShell');
			const result = await runCommand(command.startsWith('-NoProfile') ? command : '-NoProfile ' + command,
				shellEnvironment(shell, path));
			expect(result.code, result.stderr).toBe(0);
			expect(result.stdout.replaceAll('\r\n', '\n')).toContain(expected);
			if (command.includes('Line 2')) expect(result.stdout).toContain('Line 2');
		}, integrationTestTimeoutMs,
	);
}

test.concurrent(
	'Makes package environment variables available to the executed command', async () => {
		const command = (process.platform === 'win32' ? '& ' : '') + '"' + process.execPath + '" print-env.ts';
		const result = await runCommand(command);
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout).toContain('PACKAGE_ENV:shell-package:' + join(root, 'shell-package'));
	}, integrationTestTimeoutMs,
);
