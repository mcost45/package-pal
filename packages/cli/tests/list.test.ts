import { join } from 'path';
import {
	expect,
	test,
} from 'bun:test';
import {
	bunCommand,
	runCli,
	withWorkspace,
	writePackage,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

const withFixture = (run: (root: string) => Promise<void>) => withWorkspace(async (root) => {
	await Bun.write(join(root, 'ppal.config.ts'), 'export default { adapter: "package-json", packages: "*" };');
	await run(root);
});

test('Explains the missing SDK when a workspace selects MSBuild', () => withWorkspace(async (root) => {
	await Bun.write(join(root, 'ppal.config.ts'), 'export default { adapter: "auto" };');
	await Bun.write(join(root, 'Library.csproj'), '<Project Sdk="Microsoft.NET.Sdk"/>');
	const result = await runCli(
		root,
		['list', '--json'],
		{ PATH: root },
	);
	expect(result.code).toBe(1);
	expect((JSON.parse(result.stdout) as { error: string }).error).toContain('requires a compatible .NET SDK');
}));
const diamond = async (root: string, deep = false) => {
	await writePackage(
		root,
		'A',
		'1.0.0',
		{
			B: '*',
			C: '*',
		},
	);
	await writePackage(
		root,
		'B',
		'2.0.0',
		{ D: '*' },
	);
	await writePackage(
		root,
		'C',
		'3.0.0',
		{ D: '*' },
	);
	await writePackage(
		root,
		'D',
		'4.0.0',
		deep ? { E: '*' } : {},
	);
	if (deep) await writePackage(
		root,
		'E',
		'5.0.0',
	);
};

test.concurrent.each([
	{
		config: {},
		names: ['Example', 'Lib'],
	},
	{
		config: { packages: 'packages/*' },
		names: ['Lib'],
	},
])('Honors MSBuild scan scope for $config', ({
	config,
	names,
}) => withWorkspace(async (root) => {
	await Bun.write(join(root, 'ppal.config.ts'), 'export default ' + JSON.stringify({
		adapter: 'msbuild',
		...config,
	}));
	await Bun.write(join(root, 'packages/lib/Lib.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>');
	await Bun.write(join(root, 'examples/Example.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>');
	const result = await runCli(root, ['list', '--json']);
	expect(result.code, result.stderr).toBe(0);
	const { data } = JSON.parse(result.stdout) as { data: { packages: { name: string }[] } };
	expect(data.packages.map(pkg => pkg.name)).toEqual([...names]);
}), integrationTestTimeoutMs);

test.concurrent(
	'Lists dependencies as a tree through the CLI',
	() => withFixture(async (root) => {
		await diamond(root);
		const result = await runCli(root, ['list', '--reverse']);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('A@1.0.0\n├── B@2.0.0\n│   └── D@4.0.0\n└── C@3.0.0\n    └── D@4.0.0');
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Lists dependencies of the selected package',
	() => withFixture(async (root) => {
		await diamond(root);
		const result = await runCli(root, [
			'list',
			'--reverse',
			'B',
		]);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('B@2.0.0\n└── D@4.0.0');
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Abbreviates repeated dependency subtrees by default',
	() => withFixture(async (root) => {
		await diamond(root, true);
		const result = await runCli(root, ['list', '--reverse']);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('A@1.0.0\n├── B@2.0.0\n│   └── D@4.0.0\n│       └── E@5.0.0\n└── C@3.0.0\n    └── D@4.0.0 ...');
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Expands repeated dependency subtrees with --full',
	() => withFixture(async (root) => {
		await diamond(root, true);
		const result = await runCli(root, [
			'list',
			'--reverse',
			'--full',
		]);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('A@1.0.0\n├── B@2.0.0\n│   └── D@4.0.0\n│       └── E@5.0.0\n└── C@3.0.0\n    └── D@4.0.0\n        └── E@5.0.0');
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Reports an unknown package with an actionable CLI failure',
	() => withFixture(async (root) => {
		await diamond(root);
		const result = await runCli(root, ['list', 'NON_EXISTENT']);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain('Package "NON_EXISTENT" not found in the workspace.');
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Lists dependents by default',
	() => withFixture(async (root) => {
		await diamond(root);
		const result = await runCli(root, ['list']);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('D@4.0.0\n├── B@2.0.0\n│   └── A@1.0.0\n└── C@3.0.0\n    └── A@1.0.0');
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Marks a circular dependency without looping',
	() => withFixture(async (root) => {
		await writePackage(
			root,
			'X',
			'1.0.0',
			{ Y: '*' },
		);
		await writePackage(
			root,
			'Y',
			'2.0.0',
			{ X: '*' },
		);
		const result = await runCli(root, ['list', '--reverse']);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('X@1.0.0\n└── Y@2.0.0\n    └── X@1.0.0 (circular)');
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Orders tree roots and siblings by dependency order with alphabetical ties',
	() => withFixture(async (root) => {
		await writePackage(root, 'Z');
		await writePackage(root, 'W');
		await writePackage(
			root,
			'X',
			'1.0.0',
			{
				Y: '*',
				V: '*',
			},
		);
		await writePackage(root, 'V');
		await writePackage(
			root,
			'Y',
			'1.0.0',
			{ U: '*' },
		);
		await writePackage(root, 'U');
		const result = await runCli(root, ['list', '--reverse']);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('W@1.0.0\n\nX@1.0.0\n├── V@1.0.0\n└── Y@1.0.0\n    └── U@1.0.0\n\nZ@1.0.0');
	}),
	integrationTestTimeoutMs,
);

test.concurrent(
	'Lists packages in the same dependency order reported and executed by for-each',
	() => withFixture(async (root) => {
		await writePackage(
			root,
			'Worker',
			'1.0.0',
			{ Middle: '*' },
		);
		await writePackage(
			root,
			'Middle',
			'1.0.0',
			{ Lib: '*' },
		);
		await writePackage(root, 'Lib');
		await writePackage(root, 'Independent');
		await writePackage(
			root,
			'App',
			'1.0.0',
			{ Lib: '*' },
		);
		const expected = [
			'Independent',
			'Lib',
			'App',
			'Middle',
			'Worker',
		];
		const listed = await runCli(root, ['list', '--json']);
		expect(listed.code).toBe(0);
		const { data } = JSON.parse(listed.stdout) as { data: { packages: { name: string }[] } };
		expect(data.packages.map(pkg => pkg.name)).toEqual(expected);
		const script = join(root, 'print.ts');
		await Bun.write(script, 'console.log("PACKAGE:" + process.env.PP_PACKAGE_NAME);');
		const command = bunCommand(script);
		const executed = await runCli(root, [
			'for-each',
			'--json',
			'--concurrency',
			'1',
			command,
		]);
		expect(executed.code, executed.stderr).toBe(0);
		expect(JSON.parse(executed.stdout) as unknown).toMatchObject({ data: { packages: expected } });
		expect([...executed.stderr.matchAll(/PACKAGE:([^\r\n]+)/g)].map(match => match[1])).toEqual(expected);
		const reversed = await runCli(root, [
			'list',
			'--reverse',
			'--json',
		]);
		expect(reversed.code).toBe(0);
		const reverseData = JSON.parse(reversed.stdout) as { data: { packages: { name: string }[] } };
		expect(reverseData.data.packages.map(pkg => pkg.name)).toEqual([
			'App',
			'Independent',
			'Worker',
			'Middle',
			'Lib',
		]);
	}),
	integrationTestTimeoutMs,
);
