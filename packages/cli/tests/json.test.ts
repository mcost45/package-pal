import { join } from 'path';
import { assertDefined } from '@package-pal/util';
import {
	expect,
	test,
} from 'bun:test';
import packageJson from '../package.json';
import {
	runCli,
	startCli,
	withWorkspace,
	writePackage,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

const withFixture = (run: (root: string) => Promise<void>) => withWorkspace(async (root) => {
	await Bun.write(join(root, 'ppal.config.ts'), `
console.log('CONFIG_OUTPUT');
console.dir({ config: 'CONFIG_DETAILS' });
export default { adapter: 'package-json', packages: '*', logLevel: 'debug' };`);
	await writePackage(
		root,
		'app',
		'1.0.0',
		{ lib: '*' },
	);
	await writePackage(root, 'lib');
	await run(root);
});

test.concurrent(
	'Lists a structured package graph without mixing logs into JSON',
	() => withFixture(async (root) => {
		const result = await runCli(root, ['list', '--json']);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			schemaVersion: 1,
			code: 0,
			data: {
				direction: 'dependents',
				packages: [{
					name: 'lib',
					version: '1.0.0',
					path: 'lib/package.json',
					dependencies: [],
					dependents: ['app'],
				}, {
					name: 'app',
					version: '1.0.0',
					path: 'app/package.json',
					dependencies: ['lib'],
					dependents: [],
				}],
			},
			error: null,
		});
		expect(result.stderr).toContain('CONFIG_OUTPUT');
		expect(result.stderr).toContain('CONFIG_DETAILS');
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	{
		args: ['check-circular', '--json'],
		data: { cycles: [] },
	},
	{
		args: [
			'for-each',
			'--json',
			'echo CHILD_OUTPUT',
		],
		data: {
			command: 'echo CHILD_OUTPUT',
			packages: ['lib', 'app'],
		},
	},
	{
		args: [
			'bump',
			'--json',
			'lib',
			'patch',
		],
		data: {packages: [{
			name: 'lib',
			path: 'lib/package.json',
			previousVersion: '1.0.0',
			version: '1.0.1',
		}, {
			name: 'app',
			path: 'app/package.json',
			previousVersion: '1.0.0',
			version: '1.0.0',
		}]},
	},
])(
	'Returns structured results for $args',
	({
		args,
		data,
	}) => withFixture(async (root) => {
		const result = await runCli(root, [...args]);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			schemaVersion: 1,
			code: 0,
			data,
			error: null,
		});
		if (args[0] === 'for-each') expect(result.stderr).toContain('CHILD_OUTPUT');
		if (args[0] === 'bump') {
			const listed = await runCli(root, ['list', '--json']);
			const { data } = JSON.parse(listed.stdout) as {data: {packages: {
				name: string;
				version: string;
			}[];};};
			expect(data.packages.find(pkg => pkg.name === 'lib')?.version).toBe('1.0.1');
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	{
		args: ['unknown'],
		code: 2,
		message: 'No command registered',
	},
	{
		args: ['list', '--unknown'],
		code: 2,
		message: 'unknown',
	},
	{
		args: ['list', 'missing'],
		code: 2,
		message: 'not found in the workspace',
	},
	{
		args: ['for-each'],
		code: 2,
		message: 'cmd',
	},
	{
		args: [
			'for-each',
			'--concurrency',
			'abc',
			'exit 0',
		],
		code: 2,
		message: 'Concurrency must be a positive integer',
	},
	{
		args: [
			'bump',
			'lib',
			'invalid',
		],
		code: 2,
		message: 'Invalid bump version type',
	},
	{
		args: ['bump'],
		code: 2,
		message: 'requires a package name and bump version type',
	},
	{
		args: ['watch'],
		code: 1,
		message: 'No watch hooks defined',
	},
	{
		args: ['for-each', 'exit 7'],
		code: 7,
		message: 'Command failed',
	},
])(
	'Reports exit $code for $args',
	({
		args,
		code,
		message,
	}) => withFixture(async (root) => {
		const result = await runCli(root, [...args, '--json']);
		expect(result.code).toBe(code);
		const parsed = JSON.parse(result.stdout) as {
			schemaVersion: number;
			code: number;
			error: string;
		};
		expect(parsed.schemaVersion).toBe(1);
		expect(parsed.code).toBe(code);
		expect(parsed.error).toContain(message);
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each(['--help', '--version'])(
	'Formats %s as JSON without loading the workspace',
	flag => withFixture(async (root) => {
		const result = await runCli(root, ['--json', flag]);
		expect(result.code).toBe(0);
		const parsed = JSON.parse(result.stdout) as {
			code: number;
			data: { text: string };
			error: string | null;
		};
		expect(parsed.code).toBe(0);
		expect(parsed.error).toBeNull();
		if (flag === '--help') expect(parsed.data.text).toContain('Use PackagePal');
		else
			expect(parsed.data.text).toBe(assertDefined(Object.values(packageJson.optionalDependencies)[0]));
		expect(result.stderr).toBe('');
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	'FALSE',
	'off',
	'0',
	'no',
	'f',
])(
	'Preserves text output for --json=%s before and after the command',
	value => withFixture(async (root) => {
		for (const args of [['list', '--json=' + value], ['--json=' + value, 'list']]) {
			const result = await runCli(root, args);
			expect(result.code).toBe(0);
			expect(result.stdout).toContain('lib@1.0.0');
			expect(result.stdout).toContain('app@1.0.0');
			expect(result.stdout).not.toContain('schemaVersion');
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each(['off', '0'])(
	'Preserves text output for --json=%s with root integrations',
	value => withFixture(async (root) => {
		const result = await runCli(root, ['--json=' + value, '--version']);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe(assertDefined(Object.values(packageJson.optionalDependencies)[0]));
		expect(result.stderr).toBe('');
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each(['yes', '1'])(
	'Produces structured output for --json=%s',
	value => withFixture(async (root) => {
		const result = await runCli(root, ['list', '--json=' + value]);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout) as unknown).toMatchObject({
			code: 0,
			data: { packages: [{ name: 'lib' }, { name: 'app' }] },
		});
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	{
		hook: '() => { process.exitCode = 7; }',
		code: 7,
	},
	{
		hook: '() => { throw Object.assign(new Error("HOOK_FAILED"), { exitCode: 13 }); }',
		code: 13,
	},
	{
		hook: '() => "exit 23"',
		code: 23,
	},
	{
		hook: '() => { throw new Error("HOOK_FAILED"); }',
		code: 1,
	},
])(
	'Preserves hook exit $code in text and JSON output',
	({
		hook,
		code,
	}) => withFixture(async (root) => {
		for (const json of [false, true]) {
			await Bun.write(join(root, 'ppal.config.ts'), `export default {
  adapter: 'package-json', packages: '*', logLevel: 'silent',
  bump: { hooks: { onPackagesReady: ${hook} } },
};`);
			const result = await runCli(root, [
				'bump',
				'lib',
				'patch',
				...(json ? ['--json'] : []),
			]);
			expect(result.code).toBe(code);
			if (json) expect(JSON.parse(result.stdout) as unknown).toMatchObject({ code });
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	7,
	130,
	137,
	143,
])(
	'Preserves subprocess exit %s in JSON and process status',
	code => withFixture(async (root) => {
		const result = await runCli(root, [
			'for-each',
			'--json',
			'exit ' + code.toString(),
		]);
		expect(result.code).toBe(code);
		expect(JSON.parse(result.stdout) as unknown).toMatchObject({ code });
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	'central',
	'property',
])(
	'Reports dependency updates stored in an MSBuild %s file',
	location => withFixture(async (root) => {
		await Bun.write(join(root, 'ppal.config.ts'), `export default {
  adapter: 'msbuild', packages: '**/*.csproj', logLevel: 'silent',
};`);
		const central = location === 'central';
		const backingPath = join(root, central ? 'Directory.Packages.props' : 'Directory.Build.props');
		await Bun.write(backingPath, central
			? '<Project><PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup><PackageVersion Include="Lib" Version="1.0.0"/></ItemGroup></Project>'
			: '<Project><PropertyGroup><LibVersion>1.0.0</LibVersion></PropertyGroup></Project>');
		await Bun.write(join(root, 'lib/Lib.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><PropertyGroup><Version>1.0.0</Version></PropertyGroup></Project>');
		const appPath = join(root, 'app/App.csproj');
		const appContent = `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><PropertyGroup><Version>2.0.0</Version></PropertyGroup><ItemGroup><PackageReference Include="Lib"${location === 'property' ? ' Version="[$(LibVersion)]"' : ''}/></ItemGroup></Project>`;
		await Bun.write(appPath, appContent);
		await Bun.write(join(root, 'second/Second.csproj'), appContent);
		const result = await runCli(root, [
			'bump',
			'--json',
			'Lib',
			'major',
			'--exact',
		]);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout) as unknown).toMatchObject({data: {packages: [
			{
				name: 'Lib',
				path: 'lib/Lib.csproj',
				previousVersion: '1.0.0',
				version: '2.0.0',
			},
			{
				name: 'App',
				path: 'app/App.csproj',
				previousVersion: '2.0.0',
				version: '2.0.0',
			},
			{
				name: 'Second',
				path: 'second/Second.csproj',
				previousVersion: '2.0.0',
				version: '2.0.0',
			},
		]}});
		expect(await Bun.file(appPath).text()).toBe(appContent);
		expect(await Bun.file(backingPath).text()).toContain(central ? 'Version="[2.0.0]"' : '<LibVersion>2.0.0</LibVersion>');
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Excludes unchanged dependents from bump results',
	() => withFixture(async (root) => {
		await writePackage(
			root,
			'app',
			'1.0.0',
			{ lib: '^1.0.0' },
		);
		const result = await runCli(root, [
			'bump',
			'--json',
			'lib',
			'patch',
		]);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout) as unknown).toMatchObject({data: {packages: [{
			name: 'lib',
			previousVersion: '1.0.0',
			version: '1.0.1',
		}]}});
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Reports source and cascaded version changes',
	() => withFixture(async (root) => {
		const result = await runCli(root, [
			'bump',
			'--json',
			'lib',
			'patch',
			'--cascade',
			'minor',
		]);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout) as unknown).toMatchObject({data: {packages: [{
			name: 'lib',
			previousVersion: '1.0.0',
			version: '1.0.1',
		}, {
			name: 'app',
			previousVersion: '1.0.0',
			version: '1.1.0',
		}]}});
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([false, true])(
	'Reports cycles with --error=%s',
	error => withFixture(async (root) => {
		await writePackage(
			root,
			'lib',
			'1.0.0',
			{ app: '*' },
		);
		const result = await runCli(root, [
			'check-circular',
			'--json',
			...(error ? ['--error'] : []),
		]);
		expect(result.code).toBe(error ? 1 : 0);
		expect(JSON.parse(result.stdout)).toMatchObject({
			code: error ? 1 : 0,
			data: {cycles: [[
				'app',
				'lib',
				'app',
			]]},
		});
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Streams watch output as JSON across file changes',
	() => withFixture(async (root) => {
		await Bun.write(join(root, 'ppal.config.ts'), `export default {
  adapter: 'package-json', packages: '*', logLevel: 'silent',
  watch: { debounceMs: 20, hooks: {
    onPackagesReady: props => console.log(props.totalChanges.size ? 'WATCH_CHANGED' : 'WATCH_READY'),
  } },
};`);
		const cli = startCli(root, ['watch', '--json']);
		try {
			await cli.waitFor(/WATCH_READY/);
			await Bun.write(join(root, 'lib/source.ts'), 'changed');
			await cli.waitFor(/WATCH_CHANGED/);
		} finally {
			await cli.stop();
		}
		const { stdout } = await cli.waitForExit();
		const events = stdout
			.trim()
			.split('\n')
			.map(line => JSON.parse(line) as unknown);
		expect(events).toContainEqual({
			schemaVersion: 1,
			code: 0,
			data: { watching: ['lib', 'app'] },
			error: null,
		});
		expect(events).toContainEqual({
			schemaVersion: 1,
			type: 'output',
			stream: 'stdout',
			text: 'WATCH_CHANGED\n',
		});
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	{
		hookName: 'onInit',
		hook: '() => "exit 7"',
		code: 7,
		message: 'Watch initialization failed.',
	},
	{
		hookName: 'onInit',
		hook: 'async () => { throw new Error("INIT_FAILED"); }',
		code: 1,
		message: 'INIT_FAILED',
	},
	{
		hookName: 'onPackagesReady',
		hook: '() => "exit 7"',
		code: 7,
		message: 'Watch hook \'packages ready\' failed.',
	},
	{
		hookName: 'onPackagesReady',
		hook: 'async () => { throw new Error("READY_FAILED"); }',
		code: 1,
		message: 'READY_FAILED',
	},
])(
	'Reports watch startup failure as a JSON result (hook=$hookName, exit=$code)',
	({
		hookName,
		hook,
		code,
		message,
	}) => withFixture(async (root) => {
		await Bun.write(join(root, 'ppal.config.ts'), `export default {
  adapter: 'package-json', packages: '*', logLevel: 'silent',
  watch: { hooks: { ${hookName}: ${hook} } },
};`);
		const result = await runCli(root, ['watch', '--json']);
		expect(result.code).toBe(code);
		const events = result.stdout
			.trim()
			.split('\n')
			.map(line => JSON.parse(line) as {
				code?: number;
				error?: string;
			});
		const failure = events.find(event => event.code !== undefined);
		expect(failure).toMatchObject({
			schemaVersion: 1,
			code,
			data: null,
		});
		expect(failure?.error).toContain(message);
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Accepts --json before the command and preserves package filtering',
	() => withFixture(async (root) => {
		const result = await runCli(root, [
			'--json',
			'ls',
			'--reverse',
			'lib',
		]);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout) as unknown).toMatchObject({data: {
			direction: 'dependencies',
			packages: [{
				name: 'lib',
				version: '1.0.0',
				path: 'lib/package.json',
				dependencies: [],
				dependents: ['app'],
			}],
		}});
	}),
	integrationTestTimeoutMs,
);
