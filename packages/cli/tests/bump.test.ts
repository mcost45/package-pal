import { unlink } from 'fs/promises';
import { join } from 'path';
import { stripVTControlCharacters } from 'util';
import {
	expect,
	test,
} from 'bun:test';
import {
	runCli,
	startInteractiveCli,
	withWorkspace,
	writePackage,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

const withFixture = (run: (root: string) => Promise<void>) => withWorkspace(async (root) => {
	await Bun.write(join(root, 'ppal.config.ts'), 'export default { adapter: "package-json", packages: "*", logLevel: "silent" };');
	await writePackage(
		root,
		'App',
		'1.0.0',
		{ Lib: '*' },
	);
	await writePackage(root, 'Lib');
	await writePackage(root, 'Zed');
	await run(root);
});

test.concurrent('Rejects a reference edit that would change an unplanned project version', () => withWorkspace(async (root) => {
	await Bun.write(join(root, 'ppal.config.ts'), 'export default { adapter: "msbuild" };');
	const shared = '<Project><PropertyGroup><SharedVersion>1.0.0</SharedVersion></PropertyGroup></Project>';
	const lib = '<Project><PropertyGroup><Version>1.0.0</Version></PropertyGroup></Project>';
	await Bun.write(join(root, 'Directory.Build.props'), shared);
	await Bun.write(join(root, 'Lib.csproj'), lib);
	await Bun.write(join(root, 'App.csproj'), '<Project><ItemGroup><PackageReference Include="Lib" Version="$(SharedVersion)"/></ItemGroup></Project>');
	await Bun.write(join(root, 'Other.csproj'), '<Project><PropertyGroup><Version>$(SharedVersion)</Version></PropertyGroup></Project>');
	const result = await runCli(root, [
		'bump',
		'Lib',
		'major',
	]);
	expect(result.code).toBe(1);
	expect(result.stderr).toContain('SharedVersion');
	expect(result.stderr).toContain('Other');
	expect(await Bun.file(join(root, 'Lib.csproj')).text()).toBe(lib);
	expect(await Bun.file(join(root, 'Directory.Build.props')).text()).toBe(shared);
}));

test.concurrent('A non-cascading bump updates only direct consumers', () => withWorkspace(async (root) => {
	await Bun.write(join(root, 'ppal.config.ts'), 'export default { adapter: "msbuild" };');
	const central = '<Project><ItemGroup><PackageVersion Include="Lib" Version="1.0.0"/></ItemGroup></Project>';
	await Bun.write(join(root, 'Lib.csproj'), '<Project/>');
	await Bun.write(join(root, 'Middle.csproj'), '<Project><ItemGroup><PackageReference Include="Lib" Version="1.0.0"/></ItemGroup></Project>');
	await Bun.write(join(root, 'app/App.csproj'), '<Project><ItemGroup><ProjectReference Include="../Middle.csproj"/></ItemGroup></Project>');
	await Bun.write(join(root, 'app/Directory.Packages.props'), central);
	const result = await runCli(root, [
		'bump',
		'Lib',
		'major',
		'--json',
	]);
	expect(result.code, result.stderr).toBe(0);
	const { data } = JSON.parse(result.stdout) as { data: { packages: { name: string }[] } };
	expect(data.packages.map(pkg => pkg.name)).toEqual(['Lib', 'Middle']);
	expect(await Bun.file(join(root, 'app/Directory.Packages.props')).text()).toBe(central);
}));

test.concurrent.each([
	{
		cascade: 'minor',
		code: 1,
		inherited: false,
	},
	{
		cascade: 'patch',
		code: 0,
		inherited: false,
	},
	{
		cascade: undefined,
		code: 1,
		inherited: true,
	},
])(
	'Only accepts compatible shared MSBuild versions (cascade=$cascade, inherited=$inherited)',
	({
		cascade,
		code,
		inherited,
	}) => withFixture(async (root) => {
		await Bun.write(join(root, 'ppal.config.ts'), 'export default { adapter: "msbuild", packages: "**/*.csproj", logLevel: "silent" };');
		const propsPath = join(root, 'Directory.Build.props');
		const property = inherited ? 'Version' : 'SharedVersion';
		const props = `<Project><PropertyGroup><${property}>1.0.0</${property}></PropertyGroup></Project>`;
		const version = inherited ? '' : '<PropertyGroup><Version>$(SharedVersion)</Version></PropertyGroup>';
		const appPath = join(root, 'App/App.csproj');
		const app = `<Project>${version}<ItemGroup><PackageReference Include="Lib" Version="[1.0.0]"/></ItemGroup></Project>`;
		const libPath = join(root, 'Lib/Lib.csproj');
		const lib = `<Project>${version}</Project>`;
		await Bun.write(propsPath, props);
		await Bun.write(appPath, app);
		await Bun.write(libPath, lib);
		const result = await runCli(root, [
			'bump',
			'Lib',
			'patch',
			...(cascade ? ['--cascade', cascade] : []),
			'--exact',
			'--json',
		]);
		expect(result.code).toBe(code);
		if (code) {
			const { error } = JSON.parse(result.stdout) as { error: string };
			expect(error).toContain(property);
			expect(error).toContain('Lib');
			expect(error).toContain('App');
			expect(await Bun.file(propsPath).text()).toBe(props);
			expect(await Bun.file(appPath).text()).toBe(app);
			expect(await Bun.file(libPath).text()).toBe(lib);
		} else {
			expect(JSON.parse(result.stdout) as unknown).toMatchObject({data: {packages: [{
				name: 'Lib',
				version: '1.0.1',
			}, {
				name: 'App',
				version: '1.0.1',
			}]}});
			const listed = await runCli(root, ['list', '--json']);
			expect(listed.code).toBe(0);
			expect(JSON.parse(listed.stdout) as unknown).toMatchObject({data: {packages: [{
				name: 'Lib',
				version: '1.0.1',
			}, {
				name: 'App',
				version: '1.0.1',
			}]}});
			expect(await Bun.file(appPath).text()).toContain('Version="[1.0.1]"');
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([{
	searchable: false,
	expected: /\bApp\b[\s\S]*\bLib\b[\s\S]*\bZed\b/,
}, {
	searchable: true,
	expected: /\bApp\b[\s\S]*\bExtra\b[\s\S]*\bLib\b[\s\S]*\bZed\b/,
}])(
	'Lists bump choices alphabetically when searchable=$searchable',
	({
		searchable,
		expected,
	}) => withFixture(async (root) => {
		if (searchable) await writePackage(root, 'Extra');
		const cli = startInteractiveCli(root, ['bump']);
		try {
			await cli.waitFor(/Select a package/);
			await cli.waitFor(/Zed/);
			expect(stripVTControlCharacters(cli.output)).toMatch(expected);
			expect(cli.output).toContain('1.0.0');
			expect(cli.output).toContain('App/package.json');
			if (searchable) expect(cli.output).toContain('Type to search packages...');
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

const captureFiles = (root: string, paths = [
	'App/package.json',
	'Lib/package.json',
	'Zed/package.json',
]) => Promise.all(paths.map(async (path) => {
	const file = Bun.file(join(root, path));
	return await file.exists() ? file.bytes() : null;
}));

const configureHooks = (
	root: string,
	adapter = 'package-json',
	packages = '*',
	logLevel = 'silent',
) => Bun.write(join(root, 'ppal.config.ts'), `
import { appendFileSync } from 'fs';
export default {
  adapter: ${JSON.stringify(adapter)}, packages: ${JSON.stringify(packages)}, logLevel: ${JSON.stringify(logLevel)},
  bump: { hooks: { onProcessPackage: ({ name, version }) => { appendFileSync('hooks.log', name + ':' + version + '\\n'); } } },
};
`);

const choosePatch = async (cli: ReturnType<typeof startInteractiveCli>) => {
	await cli.waitFor(/Select bump type for Lib \(1\.0\.0\)/);
	await cli.write('\r');
	await cli.waitFor(/Select cascade bump type/);
};

const logLevels = [
	{
		logLevel: 'debug',
		feedback: true,
	},
	{
		logLevel: 'info',
		feedback: true,
	},
	{
		logLevel: 'warn',
		feedback: false,
	},
	{
		logLevel: 'error',
		feedback: false,
	},
	{
		logLevel: 'silent',
		feedback: false,
	},
];

test.concurrent.each([
	'package',
	'type',
	'cascade',
	'confirmation',
	'decline',
])(
	'Cancels at %s without changing files or invoking hooks',
	stage => withFixture(async (root) => {
		await configureHooks(root);
		const original = await captureFiles(root);
		const cli = startInteractiveCli(root, stage === 'package' ? ['bump'] : ['bump', 'Lib']);
		try {
			if (stage === 'package') await cli.waitFor(/Select a package/);
			else if (stage === 'type') await cli.waitFor(/Select bump type/);
			else {
				await choosePatch(cli);
				if (stage !== 'cascade') {
					await cli.write('\r');
					await cli.waitFor(/Apply changes to 2 files/);
					expect(cli.output).toContain('Lib: 1.0.0 → 1.0.1');
					expect(cli.output).toContain('Lib/package.json');
					expect(await Bun.file(join(root, 'hooks.log')).exists()).toBe(false);
				}
			}
			await cli.write(stage === 'decline' ? 'n\r' : '\x03');
			const result = await cli.waitForExit();
			expect(result.code).toBe(0);
			expect(result.stdout).toContain('Bump cancelled. No files changed.');
			expect(result.stderr).toBe('');
			expect(await captureFiles(root)).toEqual(original);
			expect(await Bun.file(join(root, 'hooks.log')).exists()).toBe(false);
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each(logLevels)(
	'Applies the confirmed cascade and runs hooks only after confirmation (logLevel=$logLevel)',
	({
		logLevel,
		feedback,
	}) => withFixture(async (root) => {
		await configureHooks(
			root,
			'package-json',
			'*',
			logLevel,
		);
		const original = await captureFiles(root);
		const cli = startInteractiveCli(root, [
			'bump',
			'Lib',
			'--exact',
			'--cascade',
			'patch',
		]);
		try {
			await cli.waitFor(/Select bump type for Lib/);
			expect(cli.output).toContain('1.0.0 → 1.0.1');
			await cli.write('\r');
			await cli.waitFor(/Apply changes to 2 files/);
			expect(cli.output).toContain('Lib: 1.0.0 → 1.0.1');
			expect(cli.output).toContain('App: 1.0.0 → 1.0.1');
			expect(cli.output).not.toContain('Select cascade bump type');
			expect(cli.output).toContain('onProcessPackage');
			expect(await captureFiles(root)).toEqual(original);
			expect(await Bun.file(join(root, 'hooks.log')).exists()).toBe(false);
			await cli.write('\r');
			const result = await cli.waitForExit();
			expect(result.code).toBe(0);
			for (const message of [
				'Checking bump inputs',
				'Applying version changes',
				'Updated 2 packages.',
			]) {
				expect(result.stdout.includes(message)).toBe(feedback);
			}
			expect(result.stderr).toBe('');
			expect(await Bun.file(join(root, 'Lib/package.json')).json()).toMatchObject({ version: '1.0.1' });
			expect(await Bun.file(join(root, 'App/package.json')).json()).toMatchObject({
				version: '1.0.1',
				dependencies: { Lib: '1.0.1' },
			});
			// The public hook receives each bumped package's new version, exactly once.
			const hookEvents = (await Bun.file(join(root, 'hooks.log')).text()).trim().split('\n');
			expect(hookEvents.toSorted()).toEqual(['App:1.0.1', 'Lib:1.0.1']);
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

const versionChoices: {
	type: string;
	down: number;
	version?: string;
	next: string;
	configuredPreId?: string;
	preId?: string;
}[] = [
	{
		type: 'patch',
		down: 0,
		version: '1.2.3',
		next: '1.2.4',
	},
	{
		type: 'minor',
		down: 1,
		version: '1.2.3',
		next: '1.3.0',
	},
	{
		type: 'major',
		down: 2,
		version: '1.2.3',
		next: '2.0.0',
	},
	{
		type: 'prepatch',
		down: 3,
		version: '1.2.3',
		next: '1.2.4-0',
	},
	{
		type: 'preminor',
		down: 4,
		version: '1.2.3',
		next: '1.3.0-0',
	},
	{
		type: 'premajor',
		down: 5,
		version: '1.2.3',
		next: '2.0.0-0',
	},
	{
		type: 'prerelease',
		down: 6,
		version: '1.2.3',
		next: '1.2.4-0',
	},
	{
		type: 'patch',
		down: 0,
		version: '1.2.4-beta.2',
		next: '1.2.4',
	},
	{
		type: 'prerelease',
		down: 6,
		version: '1.2.4-beta.2',
		next: '1.2.4-beta.3',
	},
	{
		type: 'preminor',
		down: 4,
		version: '1.2.3',
		next: '1.3.0-beta.0',
		configuredPreId: 'beta',
	},
	{
		type: 'preminor',
		down: 4,
		version: '1.2.3',
		next: '1.3.0-rc.0',
		configuredPreId: 'beta',
		preId: 'rc',
	},
	{
		type: 'patch',
		down: 0,
		next: '1.0.1',
	},
];

test.concurrent.each(versionChoices)(
	'Shows and applies $type for a package without dependents (version=$version, next=$next)',
	({
		down,
		version,
		next,
		configuredPreId,
		preId,
	}) => withFixture(async (root) => {
		await Bun.write(join(root, 'Zed/package.json'), JSON.stringify({
			name: 'Zed',
			version,
		}));
		if (configuredPreId) await Bun.write(join(root, 'ppal.config.ts'), `export default {
  adapter: 'package-json', packages: '*', logLevel: 'silent',
  version: { preId: ${JSON.stringify(configuredPreId)} },
};`);
		const cli = startInteractiveCli(root, [
			'bump',
			'Zed',
			...(preId ? ['--preid', preId] : []),
		]);
		try {
			await cli.waitFor(/Select bump type for Zed/);
			if (down) await cli.write('\x1b[B'.repeat(down));
			const transition = `${version ?? '1.0.0'} → ${next}`;
			await cli.waitFor(new RegExp(transition.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
			expect(cli.output).toContain(transition);
			await cli.write('\r');
			await cli.waitFor(/Apply changes to 1 file/);
			expect(cli.output).not.toContain('Select cascade bump type');
			await cli.write('\r');
			const result = await cli.waitForExit();
			expect(result.code).toBe(0);
			expect(await Bun.file(join(root, 'Zed/package.json')).json()).toMatchObject({ version: next });
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Filters searchable package choices using typed input',
	() => withFixture(async (root) => {
		await writePackage(root, 'Extra');
		const cli = startInteractiveCli(root, ['bump']);
		try {
			await cli.waitFor(/Type to search packages/);
			await cli.write('Lib\r');
			await cli.waitFor(/Select bump type for Lib \(1\.0\.0\)/);
			await cli.write('\x03');
			expect((await cli.waitForExit()).code).toBe(0);
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([...logLevels.map(level => ({
	...level,
	searchable: false,
})), {
	logLevel: 'info',
	feedback: true,
	searchable: true,
}])(
	'Completes a guided dry run without writes or hooks (searchable=$searchable, logLevel=$logLevel)',
	({
		searchable,
		logLevel,
		feedback,
	}) => withFixture(async (root) => {
		await configureHooks(
			root,
			'package-json',
			'*',
			logLevel,
		);
		const extras = searchable ? Array.from({ length: 24 }, (_, index) => `Extra${String(index).padStart(2, '0')}`) : [];
		await Promise.all(extras.map(name => writePackage(root, name)));
		const paths = [
			'App/package.json',
			'Lib/package.json',
			'Zed/package.json',
			...extras.map(name => `${name}/package.json`),
		];
		const original = await captureFiles(root, paths);
		const cli = startInteractiveCli(root, ['bump', '--dry-run']);
		try {
			await cli.waitFor(/Select a package/);
			expect(cli.output.includes(`Found ${String(searchable ? 27 : 3)} workspace packages.`)).toBe(feedback);
			await cli.write(searchable ? 'Lib\r' : '\x1b[B\r');
			await cli.waitFor(/Select bump type for Lib/);
			await cli.write('\x1b[B');
			await cli.waitFor(/1\.0\.0 → 1\.1\.0/);
			await cli.write('\r');
			await cli.waitFor(/Select cascade bump type/);
			await cli.write('\x1b[B\r');
			const result = await cli.waitForExit();
			expect(result.code).toBe(0);
			for (const message of [
				'PackagePal · bump preview',
				'Scanning workspace packages',
				'Calculating version changes',
			]) {
				expect(result.stdout.includes(message)).toBe(feedback);
			}
			expect(result.stdout).toContain('File changes');
			expect(result.stdout).toContain('Lib: 1.0.0 → 1.1.0');
			expect(result.stdout).toContain('App: 1.0.0 → 1.0.1');
			expect(result.stdout).toContain('Skipped hooks: onProcessPackage.');
			expect(result.stdout).toContain('Dry run complete. No files changed.');
			expect(result.stdout).not.toContain('Apply changes');
			expect(await captureFiles(root, paths)).toEqual(original);
			expect(await Bun.file(join(root, 'hooks.log')).exists()).toBe(false);
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each(logLevels)(
	'Runs a fully specified terminal bump without prompts (logLevel=$logLevel)',
	({
		logLevel,
		feedback,
	}) => withFixture(async (root) => {
		await configureHooks(
			root,
			'package-json',
			'*',
			logLevel,
		);
		const cli = startInteractiveCli(root, [
			'bump',
			'Lib',
			'patch',
		]);
		try {
			const result = await cli.waitForExit();
			expect(result.code).toBe(0);
			if (feedback) {
				for (const message of [
					'PackagePal · bump',
					'Scanning workspace packages',
					'Applying version changes',
					'Updated packages',
					'Updated 2 packages.',
				]) {
					expect(result.stdout).toContain(message);
				}
			} else expect(result.stdout).toBe('');
			expect(result.stdout).not.toContain('Select bump type');
			expect(result.stdout).not.toContain('Apply changes to');
			expect(result.stderr).toBe('');
			expect(await Bun.file(join(root, 'Lib/package.json')).json()).toMatchObject({ version: '1.0.1' });
			expect(await Bun.file(join(root, 'hooks.log')).text()).toBe('Lib:1.0.1\n');
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Keeps terminal JSON output free of prompts and decoration',
	() => withFixture(async (root) => {
		const cli = startInteractiveCli(root, [
			'bump',
			'Lib',
			'patch',
			'--json',
		]);
		try {
			const result = await cli.waitForExit();
			expect(result.code).toBe(0);
			expect(result.stdout).toBe(stripVTControlCharacters(result.stdout));
			expect(JSON.parse(result.stdout) as unknown).toMatchObject({
				code: 0,
				data: {packages: [{
					name: 'Lib',
					previousVersion: '1.0.0',
					version: '1.0.1',
				}, { name: 'App' }]},
			});
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([{ args: ['bump'] }, { args: ['bump', 'Lib'] }])(
	'Rejects incomplete piped bump arguments $args without opening prompts',
	({ args }) => withFixture(async (root) => {
		const original = await captureFiles(root);
		const result = await runCli(root, [...args]);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain('Use: ppal bump <package> <bump-version>');
		expect(result.stdout).toBe('');
		expect(await captureFiles(root)).toEqual(original);
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each(['true', '1'])(
	'Rejects incomplete bump arguments in a terminal when CI=%s',
	ci => withFixture(async (root) => {
		const cli = startInteractiveCli(
			root,
			['bump'],
			{ CI: ci },
		);
		try {
			const result = await cli.waitForExit();
			expect(result.code).toBe(2);
			expect(result.stderr).toContain('requires a package name and bump version type');
			expect(result.stdout).toBe('');
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Rejects an empty workspace before opening a package selector',
	() => withFixture(async (root) => {
		await Bun.write(join(root, 'ppal.config.ts'), 'export default { packages: "missing/*", logLevel: "silent" };');
		const cli = startInteractiveCli(root, ['bump']);
		try {
			const result = await cli.waitForExit();
			expect(result.code).toBe(1);
			expect(result.stderr).toContain('No packages found');
			expect(result.stdout).not.toContain('Select a package');
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Rejects an invalid version before confirmation without changing files or running hooks',
	() => withFixture(async (root) => {
		await configureHooks(root);
		await writePackage(
			root,
			'Lib',
			'invalid',
		);
		const original = await captureFiles(root);
		const cli = startInteractiveCli(root, ['bump', 'Lib']);
		try {
			await cli.waitFor(/Select bump type for Lib/);
			await cli.write('\r');
			await cli.waitFor(/Select cascade bump type/);
			await cli.write('\r');
			const result = await cli.waitForExit();
			expect(result.code).toBe(1);
			expect(result.stdout).not.toContain('Apply changes');
			expect(result.stderr).toContain('version \'invalid\' is invalid');
			expect(await captureFiles(root)).toEqual(original);
			expect(await Bun.file(join(root, 'hooks.log')).exists()).toBe(false);
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each(logLevels)(
	'Shows workspace scan feedback according to logLevel=$logLevel',
	({
		logLevel,
		feedback,
	}) => withFixture(async (root) => {
		await Bun.write(join(root, 'ppal.config.ts'), `export default { adapter: 'package-json', packages: '*', logLevel: '${logLevel}' };`);
		const cli = startInteractiveCli(root, ['list']);
		try {
			const result = await cli.waitForExit();
			expect(result.code).toBe(0);
			expect(result.stdout.includes('Found 3 workspace packages.')).toBe(feedback);
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	{
		phase: 'scan',
		signal: 'SIGINT',
		code: 130,
	},
	{
		phase: 'scan',
		signal: 'SIGTERM',
		code: 143,
	},
	{
		phase: 'preview',
		signal: 'SIGINT',
		code: 130,
	},
	{
		phase: 'preview',
		signal: 'SIGTERM',
		code: 143,
	},
])(
	'Stops a bump cancelled by $signal during $phase without writes or hooks',
	({
		phase,
		signal,
		code,
	}) => withFixture(async (root) => {
		// Public logging identifies an active read-only operation. Emitting the
		// signal exercises Clack's real listeners on Windows as well as POSIX.
		const operation = phase === 'scan' ? 'Loading packages matching' : 'Bumping package';
		await Bun.write(join(root, 'ppal.config.ts'), `
import { appendFileSync } from 'fs';
let signalled = false;
export default {
  adapter: 'package-json', packages: '*', logLevel: 'info',
  logger: {
    debug(message) {
      if (!signalled && String(message).includes(${JSON.stringify(operation)})) {
        signalled = true;
        process.emit(${JSON.stringify(signal)});
      }
    },
    info() {}, warn() {}, error() {},
  },
  bump: { hooks: { onProcessPackage: () => { appendFileSync('hooks.log', 'HOOK\\n'); } } },
};`);
		const original = await captureFiles(root);
		const cli = startInteractiveCli(root, phase === 'scan'
			? [
					'bump',
					'Lib',
					'patch',
				]
			: ['bump', 'Lib']);
		try {
			if (phase === 'preview') {
				await choosePatch(cli);
				await cli.write('\r');
			}
			const result = await cli.waitForExit();
			expect(result.stdout).toContain('Canceled');
			expect(result.stderr.trim()).toBe(`Operation cancelled by ${signal}.`);
			expect(result.stderr).not.toMatch(/^\s+at\s/m);
			expect(await captureFiles(root)).toEqual(original);
			expect(await Bun.file(join(root, 'hooks.log')).exists()).toBe(false);
			expect(result.code).toBe(code);
			expect(result.stdout).not.toContain('Updated packages');
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	{
		change: 'source version',
		edit: (root: string) => writePackage(
			root,
			'Lib',
			'2.0.0',
		),
	},
	{
		change: 'dependent reference',
		edit: (root: string) => writePackage(
			root,
			'App',
			'1.0.0',
			{ Lib: '^2.0.0' },
		),
	},
	{
		change: 'new dependent',
		edit: (root: string) => writePackage(
			root,
			'New',
			'1.0.0',
			{ Lib: '*' },
		),
	},
	{
		change: 'deleted source',
		edit: (root: string) => unlink(join(root, 'Lib/package.json')),
	},
])(
	'Rejects a confirmed bump after an external $change change without applying edits or hooks',
	({ edit }) => withFixture(async (root) => {
		await configureHooks(root);
		const cli = startInteractiveCli(root, ['bump', 'Lib']);
		try {
			await choosePatch(cli);
			await cli.write('\r');
			await cli.waitFor(/Apply changes to 2 files/);
			await edit(root);
			const paths = [
				'App/package.json',
				'Lib/package.json',
				'Zed/package.json',
				'New/package.json',
			];
			const edited = await captureFiles(root, paths);
			await cli.write('\r');
			const result = await cli.waitForExit();
			expect(await captureFiles(root, paths)).toEqual(edited);
			expect(await Bun.file(join(root, 'hooks.log')).exists()).toBe(false);
			expect(result.code).toBe(1);
			expect(result.stderr).toMatch(/changed since.*preview/);
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	'version',
	'formatting',
	'read-only central file',
	'read-only central range',
	'nearer central file',
])(
	'Rejects a confirmed MSBuild bump after a shared input changes (%s)',
	change => withWorkspace(async (root) => {
		await configureHooks(
			root,
			'msbuild',
			'**/*.csproj',
		);
		const nearer = change === 'nearer central file';
		const central = change.startsWith('read-only central') || nearer;
		const sharedPath = central ? 'Directory.Packages.props' : 'Directory.Build.props';
		const shared = central
			? '<Project><PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup><PackageVersion Include="Lib" Version="[1.0.0,2.0.0)"/></ItemGroup></Project>'
			: '<Project><PropertyGroup><LibVersion>1.0.0</LibVersion></PropertyGroup></Project>';
		await Bun.write(join(root, sharedPath), shared);
		await Bun.write(join(root, 'Lib/Lib.csproj'), `<Project><PropertyGroup><Version>${central ? '1.0.0' : '$(LibVersion)'}</Version></PropertyGroup></Project>`);
		await Bun.write(join(root, 'App/App.csproj'), `<Project><PropertyGroup><Version>1.0.0</Version></PropertyGroup><ItemGroup><PackageReference Include="Lib"${central && !nearer ? '' : ' Version="[1.0.0,2.0.0)"'}/></ItemGroup></Project>`);
		const cli = startInteractiveCli(root, ['bump', 'Lib']);
		try {
			await choosePatch(cli);
			await cli.write('\r');
			await cli.waitFor(/Apply changes to 1 file/);
			if (central) expect(cli.output).not.toContain(sharedPath);
			if (nearer) await Bun.write(join(root, 'App/Directory.Packages.props'), '<Project><ItemGroup><PackageVersion Include="Lib" Version="9.0.0"/></ItemGroup></Project>');
			else await Bun.write(join(root, sharedPath), change === 'version'
				? shared.replace('1.0.0', '2.0.0')
				: change === 'read-only central range'
					? shared.replace('2.0.0', '3.0.0')
					: shared + '\n<!-- Edited while confirmation was open -->\n');
			const paths = [
				'Lib/Lib.csproj',
				'App/App.csproj',
				sharedPath,
				...(nearer ? ['App/Directory.Packages.props'] : []),
			];
			const edited = await captureFiles(root, paths);
			await cli.write('\r');
			const result = await cli.waitForExit();
			expect(await captureFiles(root, paths)).toEqual(edited);
			expect(await Bun.file(join(root, 'hooks.log')).exists()).toBe(false);
			expect(result.code).toBe(1);
			expect(result.stderr).toMatch(/changed since.*preview/);
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	{
		phase: 'scan',
		delayed: false,
	},
	{
		phase: 'preview',
		delayed: false,
	},
	{
		phase: 'scan',
		delayed: true,
	},
	{
		phase: 'preview',
		delayed: true,
	},
])(
	'Cancels a pending $phase with keyboard Ctrl+C before I/O completes (delayed=$delayed)',
	({
		phase,
		delayed,
	}) => withFixture(async (root) => {
		// Hold an I/O boundary pending so keyboard input cannot race task completion.
		// Other file operations use real temporary files; Clack and CLI code stay real.
		const operation = phase === 'scan' ? 'Loading packages matching' : 'Bumping package';
		const readMethod = phase === 'scan' ? 'text' : 'bytes';
		await Bun.write(join(root, 'ppal.config.ts'), `
import { appendFileSync } from 'fs';
let gated = false;
export default {
  adapter: 'package-json', packages: '*', logLevel: 'info',
  logger: {
    debug(message) {
      if (gated || !String(message).includes(${JSON.stringify(operation)})) return;
      gated = true;
      const file = Bun.file.bind(Bun);
      Bun.file = (...args) => {
        const result = file(...args);
        if (String(args[0]).replaceAll('\\\\', '/').endsWith('/Lib/package.json')) {
          const read = result[${JSON.stringify(readMethod)}].bind(result);
          result[${JSON.stringify(readMethod)}] = async () => {
            process.stdout.write('READ_PENDING\\n');
            await new Promise(resolve => {
              ${delayed ? 'setTimeout(() => { appendFileSync(\'read-completed.log\', \'READ_COMPLETED\'); resolve(); }, 2500);' : ''}
            });
            return read();
          };
        }
        return result;
      };
    },
    info() {}, warn() {}, error() {},
  },
  bump: { hooks: { onProcessPackage: () => { appendFileSync('hooks.log', 'HOOK\\n'); } } },
};`);
		const original = await captureFiles(root);
		const cli = startInteractiveCli(root, phase === 'scan'
			? [
					'bump',
					'Lib',
					'patch',
				]
			: ['bump', 'Lib']);
		try {
			if (phase === 'preview') {
				await choosePatch(cli);
				await cli.write('\r');
			}
			await cli.waitFor(/READ_PENDING/);
			await cli.write('\x03');
			const result = await cli.waitForExit();
			expect(result.code).toBe(130);
			expect(result.stderr.trim()).toBe('Operation cancelled by SIGINT.');
			expect(result.stderr).not.toMatch(/^\s+at\s/m);
			expect(await Bun.file(join(root, 'read-completed.log')).exists()).toBe(false);
			expect(await captureFiles(root)).toEqual(original);
			expect(await Bun.file(join(root, 'hooks.log')).exists()).toBe(false);
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each(['utf-16le', 'utf-16be'])(
	'Applies an unchanged confirmed plan with a %s MSBuild input',
	encoding => withWorkspace(async (root) => {
		await configureHooks(
			root,
			'msbuild',
			'**/*.csproj',
		);
		const raw = `<?xml version="1.0" encoding="${encoding}"?><Project><PropertyGroup><Version>1.0.0</Version></PropertyGroup></Project>`;
		const bytes = Buffer.from(raw, 'utf16le');
		await Bun.write(join(root, 'Lib/Lib.csproj'), encoding === 'utf-16be' ? bytes.swap16() : bytes);
		const cli = startInteractiveCli(root, ['bump', 'Lib']);
		try {
			await cli.waitFor(/Select bump type for Lib/);
			await cli.write('\r');
			await cli.waitFor(/Apply changes to 1 file/);
			await cli.write('\r');
			const result = await cli.waitForExit();
			expect(result.code).toBe(0);
			const listed = await runCli(root, ['list', '--json']);
			expect(listed.code).toBe(0);
			expect(JSON.parse(listed.stdout) as unknown).toMatchObject({data: {packages: [{
				name: 'Lib',
				version: '1.0.1',
			}]}});
			expect(await Bun.file(join(root, 'hooks.log')).text()).toBe('Lib:1.0.1\n');
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);
