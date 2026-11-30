import { join } from 'path';
import { MsbuildAdapter } from '@package-pal/adapter-msbuild';
import { PackageJsonAdapter } from '@package-pal/adapter-package-json';
import {
	bumpPackageVersion,
	getPackageGraphs,
	previewBumpPackageVersion,
	readPackageData,
	readPackagePalConfig,
} from '@package-pal/core';
import {
	expect,
	test,
} from 'bun:test';
import {
	runCli,
	withWorkspace,
	writePackage,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

interface BumpPreview {
	code: number;
	error: string | null;
	data: {
		dryRun: boolean;
		packages: {
			name: string;
			previousVersion: string;
			version: string;
		}[];
		files: {
			path: string;
			previousContent: string;
			content: string;
		}[];
		skippedHooks: string[];
	};
}

const withFixture = (run: (root: string) => Promise<void>) => withWorkspace(async (root) => {
	await Bun.write(join(root, 'ppal.config.ts'), 'export default { adapter: "package-json", packages: "*", logLevel: "silent" };');
	await writePackage(root, 'lib');
	await writePackage(root, 'utils');
	await writePackage(
		root,
		'app',
		'1.0.0',
		{
			lib: '^1.0.0',
			utils: '*',
		},
	);
	await run(root);
});

test.concurrent(
	'Previews actual bump edits and skips every hook callback',
	() => withFixture(async (root) => {
		const hooks = [
			'onBeforeProcessPackage',
			'onProcessPackage',
			'onAfterProcessPackage',
			'onBeforePackagesReady',
			'onPackagesReady',
			'onAfterPackagesReady',
		];
		await Bun.write(join(root, 'ppal.config.ts'), `export default {
  adapter: 'package-json', packages: '*', logLevel: 'silent',
  bump: { hooks: { ${hooks.map(name => `${name}: () => { throw new Error('HOOK_INVOKED'); }`).join(',')} } },
};`);
		const original = await Promise.all([
			'lib',
			'app',
			'utils',
		].map(name => Bun.file(join(
			root,
			name,
			'package.json',
		)).bytes()));
		const result = await runCli(root, [
			'--dry-run',
			'--json',
			'bump',
			'lib',
			'major',
		]);
		expect(result.code).toBe(0);
		const preview = JSON.parse(result.stdout) as BumpPreview;
		expect(preview.data.dryRun).toBe(true);
		expect(preview.data.packages).toMatchObject([{
			name: 'lib',
			previousVersion: '1.0.0',
			version: '2.0.0',
		}, {
			name: 'app',
			previousVersion: '1.0.0',
			version: '1.0.0',
		}]);
		expect(preview.data.files.map(file => file.path)).toEqual(['app/package.json', 'lib/package.json']);
		expect(preview.data.files[0]?.content).toContain('^2.0.0');
		expect(preview.data.skippedHooks).toEqual(hooks);
		expect(result.stderr).not.toContain('HOOK_INVOKED');
		expect(await Promise.all([
			'lib',
			'app',
			'utils',
		].map(name => Bun.file(join(
			root,
			name,
			'package.json',
		)).bytes()))).toEqual(original);
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([false, true])(
	'Preview matches applied files with cascade=%s',
	cascade => withFixture(async (root) => {
		await writePackage(
			root,
			'web',
			'3.0.0',
			{ app: '^1.0.0' },
		);
		const args = [
			'bump',
			'lib',
			'major',
			'--exact',
			...(cascade ? ['--cascade', 'patch'] : []),
		];
		const result = await runCli(root, [
			...args,
			'--dry-run',
			'--json',
		]);
		expect(result.code).toBe(0);
		const preview = JSON.parse(result.stdout) as BumpPreview;
		expect(preview.data.files).toHaveLength(cascade ? 3 : 2);
		expect(preview.data.packages.map(({
			name,
			version,
		}) => ({
			name,
			version,
		}))).toEqual([
			{
				name: 'lib',
				version: '2.0.0',
			},
			{
				name: 'app',
				version: cascade ? '1.0.1' : '1.0.0',
			},
			...(cascade
				? [{
						name: 'web',
						version: '3.0.1',
					}]
				: []),
		]);
		for (const file of preview.data.files) expect(await Bun.file(join(root, file.path)).text()).toBe(file.previousContent);
		const applied = await runCli(root, [...args, '--json']);
		expect(applied.code).toBe(0);
		expect((JSON.parse(applied.stdout) as BumpPreview).data.packages).toEqual(preview.data.packages);
		for (const file of preview.data.files) expect(await Bun.file(join(root, file.path)).text()).toBe(file.content);
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Omits compatible dependency references from the preview',
	() => withFixture(async (root) => {
		const result = await runCli(root, [
			'bump',
			'lib',
			'patch',
			'--dry-run',
			'--json',
		]);
		expect(result.code).toBe(0);
		const preview = JSON.parse(result.stdout) as BumpPreview;
		expect(preview.data.files.map(file => file.path)).toEqual(['lib/package.json']);
		expect(preview.data.packages.map(pkg => pkg.name)).toEqual(['lib']);
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	'central',
	'property',
	'shared-own',
])(
	'Previews and merges edits to shared MSBuild %s files',
	location => withWorkspace(async (root) => {
		await Bun.write(join(root, 'ppal.config.ts'), 'export default { adapter: "msbuild", packages: "**/*.csproj", logLevel: "silent" };');
		const central = location === 'central';
		const path = central ? 'Directory.Packages.props' : 'Directory.Build.props';
		const backing = central
			? '<Project><PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup><PackageVersion Include="Lib" Version="1.0.0"/></ItemGroup></Project>'
			: '<Project><PropertyGroup><LibVersion>1.0.0</LibVersion><AppVersion>1.0.0</AppVersion></PropertyGroup></Project>';
		await Bun.write(join(root, path), backing);
		await Bun.write(join(root, 'lib/Lib.csproj'), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><PropertyGroup><Version>${location === 'shared-own' ? '$(LibVersion)' : '1.0.0'}</Version></PropertyGroup></Project>`);
		const expression = location === 'shared-own' ? '$(LibVersion)' : '[$(LibVersion)]';
		const referenceVersion = central ? '' : ` Version="${expression}"`;
		for (const name of ['app', 'second']) await Bun.write(join(
			root,
			name,
			name + '.csproj',
		), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><PropertyGroup><Version>${location === 'shared-own' ? '$(AppVersion)' : '1.0.0'}</Version></PropertyGroup><ItemGroup><PackageReference Include="Lib"${referenceVersion}/></ItemGroup></Project>`);
		const args = [
			'bump',
			'Lib',
			'major',
			'--exact',
			...(location === 'shared-own' ? ['--cascade', 'patch'] : []),
		];
		const result = await runCli(root, [
			...args,
			'--dry-run',
			'--json',
		]);
		expect(result.code).toBe(0);
		const preview = JSON.parse(result.stdout) as BumpPreview;
		expect(preview.data.packages).toHaveLength(3);
		expect(preview.data.files.filter(file => file.path === path)).toHaveLength(1);
		const backingEdit = preview.data.files.find(file => file.path === path);
		expect(backingEdit?.content).toContain(central ? 'Version="[2.0.0]"' : '<LibVersion>2.0.0</LibVersion>');
		if (location === 'shared-own') expect(backingEdit?.content).toContain('<AppVersion>1.0.1</AppVersion>');
		expect(await Bun.file(join(root, path)).text()).toBe(backing);
		const applied = await runCli(root, [...args, '--json']);
		expect(applied.code).toBe(0);
		for (const file of preview.data.files) expect(await Bun.file(join(root, file.path)).text()).toBe(file.content);
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Preview and apply both reject a dependency pin that needs a later cascade stage',
	() => withWorkspace(async (root) => {
		await Bun.write(join(root, 'ppal.config.ts'), 'export default { adapter: "msbuild", bump: { hooks: { onProcessPackage: () => {} } } };');
		await Bun.write(join(root, 'Directory.Build.props'), '<Project><PropertyGroup><ReleaseSuffix>beta.1</ReleaseSuffix></PropertyGroup></Project>');
		const version = '<PropertyGroup><Version>1.0.0-beta.1</Version></PropertyGroup>';
		const lib = `<Project Sdk="Microsoft.NET.Sdk">${version}</Project>`;
		await Bun.write(join(root, 'Lib.csproj'), lib);
		await Bun.write(join(root, 'Consumer.csproj'), `<Project Sdk="Microsoft.NET.Sdk">${version}<ItemGroup><PackageReference Include="Lib" Version="[1.0.0-$(ReleaseSuffix)]"/></ItemGroup></Project>`);
		await Bun.write(join(root, 'App.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><VersionSuffix>$(ReleaseSuffix)</VersionSuffix></PropertyGroup><ItemGroup><ProjectReference Include="Consumer.csproj"/></ItemGroup></Project>');

		const args = [
			'bump',
			'Lib',
			'prerelease',
			'--preid',
			'beta',
			'--cascade',
			'prerelease',
			'--json',
		];
		for (const command of [[...args, '--dry-run'], args]) {
			const result = await runCli(root, command);
			expect(result.code).toBe(1);
			expect((JSON.parse(result.stdout) as BumpPreview).error).toMatch(/'Lib'.*Consumer\.csproj/);
			expect(await Bun.file(join(root, 'Lib.csproj')).text()).toBe(lib);
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Retains shared-version conflict validation during preview',
	() => withWorkspace(async (root) => {
		await Bun.write(join(root, 'ppal.config.ts'), 'export default { adapter: "msbuild", packages: "**/*.csproj", logLevel: "silent" };');
		const props = '<Project><PropertyGroup><SharedVersion>1.0.0</SharedVersion></PropertyGroup></Project>';
		await Bun.write(join(root, 'Directory.Build.props'), props);
		await Bun.write(join(root, 'lib/Lib.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><PropertyGroup><Version>$(SharedVersion)</Version></PropertyGroup></Project>');
		await Bun.write(join(root, 'app/App.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><PropertyGroup><Version>$(SharedVersion)</Version></PropertyGroup><ItemGroup><PackageReference Include="Lib" Version="1.0.0"/></ItemGroup></Project>');
		const result = await runCli(root, [
			'bump',
			'Lib',
			'major',
			'--cascade',
			'patch',
			'--dry-run',
			'--json',
		]);
		expect(result.code).toBe(1);
		expect((JSON.parse(result.stdout) as BumpPreview).error).toContain('SharedVersion');
		expect(await Bun.file(join(root, 'Directory.Build.props')).text()).toBe(props);
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([true, false])(
	'Previews for-each groups with topological=%s without spawning',
	topological => withFixture(async (root) => {
		const result = await runCli(root, [
			'--json',
			'--dry-run',
			'for-each',
			'--concurrency',
			'2',
			`--topological=${String(topological)}`,
			'exit 7',
		]);
		expect(result.code).toBe(0);
		const { data } = JSON.parse(result.stdout) as {data: {
			dryRun: boolean;
			command: string;
			concurrency: number;
			topological: boolean;
			groups: {
				name: string;
				cwd: string;
				env: {
					PP_PACKAGE_NAME: string;
					PP_PACKAGE_DIR: string;
				};
			}[][];
		};};
		expect(data).toMatchObject({
			dryRun: true,
			command: 'exit 7',
			concurrency: 2,
			topological,
		});
		expect(data.groups.map(group => group.map(pkg => pkg.name))).toEqual(topological
			? [['lib', 'utils'], ['app']]
			: [[
					'lib',
					'utils',
					'app',
				]]);
		for (const pkg of data.groups.flat()) {
			expect(pkg.cwd).toBe(pkg.name);
			expect(pkg.env).toEqual({
				PP_PACKAGE_NAME: pkg.name,
				PP_PACKAGE_DIR: pkg.name,
			});
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([{
	args: [
		'bump',
		'lib',
		'major',
	],
	fragments: [
		'Dry run · bump lib major',
		'app/package.json',
		'"lib": "^2.0.0"',
		'2 files would change.',
	],
}, {
	args: ['for-each', 'exit 7'],
	fragments: [
		'Dry run · exit 7',
		'Group 2\n  app  app',
		'3 commands would run.',
	],
}])(
	'Prints useful text for $args even with a silent logger',
	({
		args,
		fragments,
	}) => withFixture(async (root) => {
		const result = await runCli(root, [...args, '--dry-run']);
		expect(result.code).toBe(0);
		for (const fragment of fragments) expect(result.stdout).toContain(fragment);
		expect(result.stdout).not.toContain('Updating');
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Shows separate text diff hunks for distant version and dependency edits',
	() => withFixture(async (root) => {
		await Bun.write(join(root, 'app/package.json'), JSON.stringify({
			name: 'app',
			version: '0.0.3',
			description: 'Unchanged application metadata.',
			keywords: [
				'package',
				'pal',
				'ppal',
			],
			scripts: {
				build: 'bun run build.ts',
				test: 'bun test',
			},
			dependencies: { lib: 'workspace:^' },
		}));
		const result = await runCli(root, [
			'bump',
			'lib',
			'major',
			'--cascade',
			'major',
			'--dry-run',
		]);
		expect(result.code).toBe(0);
		const diff = result.stdout.split('app/package.json\n')[1]?.split('\n\n')[0] ?? '';
		expect(diff.split('\n').filter(line => /^ {2}[+-]/.test(line))).toEqual([
			'  -  "version": "0.0.3",',
			'  +  "version": "1.0.0",',
			'  -    "lib": "workspace:^"',
			'  +    "lib": "workspace:^2.0.0"',
		]);
		expect(diff.match(/^ {2}@@ /gm)).toHaveLength(2);
		expect(diff).toContain('"dependencies": {');
		expect(diff).not.toContain('"keywords"');
		expect(diff).not.toContain('"scripts"');
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Rejects incomplete non-interactive text previews without prompting',
	() => withFixture(async (root) => {
		const result = await runCli(root, ['bump', '--dry-run']);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain('requires a package name and bump version type when input is not interactive');
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Previews circular packages in the final execution group',
	() => withFixture(async (root) => {
		await writePackage(
			root,
			'lib',
			'1.0.0',
			{ app: '*' },
		);
		const result = await runCli(root, [
			'for-each',
			'--dry-run',
			'--json',
			'exit 7',
		]);
		expect(result.code).toBe(0);
		const { data } = JSON.parse(result.stdout) as { data: { groups: { name: string }[][] } };
		expect(data.groups.map(group => group.map(pkg => pkg.name))).toEqual([['utils'], ['app', 'lib']]);
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Accepts explicit false to apply the bump',
	() => withFixture(async (root) => {
		const applied = await runCli(root, [
			'--dry-run=false',
			'bump',
			'lib',
			'patch',
			'--json',
		]);
		expect(applied.code).toBe(0);
		expect((JSON.parse(applied.stdout) as BumpPreview).data.dryRun).toBeUndefined();
		expect(await Bun.file(join(root, 'lib/package.json')).json()).toMatchObject({ version: '1.0.1' });
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Treats flags after -- as the command to preview',
	() => withFixture(async (root) => {
		const result = await runCli(root, [
			'for-each',
			'--dry-run',
			'--json',
			'--',
			'--dry-run',
		]);
		expect(result.code).toBe(0);
		expect((JSON.parse(result.stdout) as { data: { command: string } }).data.command).toBe('--dry-run');
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each(['package-json', 'msbuild'])(
	'Allows repeated API previews followed by a bump on the same %s workspace',
	adapterName => withWorkspace(async (root) => {
		const configPath = join(root, 'ppal.config.ts');
		await Bun.write(configPath, `export default { adapter: '${adapterName}', packages: '${adapterName === 'msbuild' ? '**/*.csproj' : '*'}', logLevel: 'silent' };`);
		const Adapter = adapterName === 'msbuild' ? MsbuildAdapter : PackageJsonAdapter;
		if (adapterName === 'msbuild') {
			await Bun.write(join(root, 'Directory.Build.props'), '<Project><PropertyGroup><LibVersion>1.0.0</LibVersion><AppVersion>1.0.0</AppVersion></PropertyGroup></Project>');
			await Bun.write(join(root, 'Lib/Lib.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><PropertyGroup><Version>$(LibVersion)</Version></PropertyGroup></Project>');
			await Bun.write(join(root, 'App/App.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><PropertyGroup><Version>$(AppVersion)</Version></PropertyGroup><ItemGroup><PackageReference Include="Lib" Version="[$(LibVersion)]"/></ItemGroup></Project>');
		} else {
			await writePackage(root, 'Lib');
			await writePackage(
				root,
				'App',
				'1.0.0',
				{ Lib: '^1.0.0' },
			);
		}
		const { config } = await readPackagePalConfig({ overrideConfigPath: configPath });
		const adapter = new Adapter();
		const packageData = await readPackageData({
			config,
			adapter,
			rootDir: root,
		});
		const packageGraphs = getPackageGraphs({
			config,
			packageData,
		});
		const options = {
			config,
			adapter,
			packageGraphs,
			packageName: 'Lib',
			type: 'major',
			cascade: 'patch',
		} as const;
		for (const preview of await Promise.all([previewBumpPackageVersion(options), previewBumpPackageVersion(options)])) {
			expect(preview.packages.toSorted((a, b) => a.name.localeCompare(b.name)).map(pkg => ({
				name: pkg.name,
				version: pkg.version,
			})))
				.toEqual([{
					name: 'App',
					version: '1.0.1',
				}, {
					name: 'Lib',
					version: '2.0.0',
				}]);
		}
		expect(packageData.map(pkg => pkg.version)).toEqual(['1.0.0', '1.0.0']);
		await bumpPackageVersion(options);
		const applied = await readPackageData({
			config,
			adapter: new Adapter(),
			rootDir: root,
		});
		expect(applied.map(pkg => ({
			name: pkg.name,
			version: pkg.version,
		}))).toEqual([{
			name: 'App',
			version: '1.0.1',
		}, {
			name: 'Lib',
			version: '2.0.0',
		}]);
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	{
		args: ['bump', '--dry-run'],
		error: 'requires a package name and bump version type',
	},
	{
		args: [
			'bump',
			'missing',
			'patch',
			'--dry-run',
		],
		error: 'Package \'missing\' not found',
	},
	{
		args: [
			'bump',
			'lib',
			'patch',
			'--dry-run=invalid',
		],
		error: 'dry-run',
	},
	{
		args: ['list', '--dry-run'],
		error: 'dry-run',
	},
	{
		args: ['watch', '--dry-run'],
		error: 'dry-run',
	},
	{
		args: ['--dry-run'],
		error: 'requires a bump or for-each command',
	},
	{
		args: [
			'for-each',
			'--dry-run',
			'--concurrency=0',
			'exit 0',
		],
		error: 'Concurrency must be a positive integer',
	},
])(
	'Rejects invalid dry-run arguments $args',
	({
		args,
		error,
	}) => withFixture(async (root) => {
		const result = await runCli(root, [...args, '--json']);
		expect(result.code).toBe(2);
		expect((JSON.parse(result.stdout) as BumpPreview).error).toContain(error);
		expect(await Bun.file(join(root, 'lib/package.json')).json()).toMatchObject({ version: '1.0.0' });
	}),
	integrationTestTimeoutMs,
);
