import { join } from 'path';
import {
	afterEach, beforeEach, expect, test,
} from 'bun:test';
import {
	createWorkspace, removeWorkspace, runCli, writePackage,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

let root: string;
beforeEach(async () => {
	root = createWorkspace();
	await Bun.write(join(root, 'ppal.config.ts'),
		'export default { adapter: "package-json", packages: "*" };');
});
afterEach(() => removeWorkspace(root));
const diamond = async (deep = false) => {
	await writePackage(
		root, 'A', '1.0.0', {
			B: '*',
			C: '*',
		},
	);
	await writePackage(
		root, 'B', '2.0.0', { D: '*' },
	);
	await writePackage(
		root, 'C', '3.0.0', { D: '*' },
	);
	await writePackage(
		root, 'D', '4.0.0', deep ? { E: '*' } : {},
	);
	if (deep) await writePackage(
		root, 'E', '5.0.0',
	);
};

test(
	'Lists dependencies as a tree through the CLI', async () => {
		await diamond();
		const result = await runCli(root, ['list', '--reverse']);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('A@1.0.0\n├── B@2.0.0\n│   └── D@4.0.0\n└── C@3.0.0\n    └── D@4.0.0');
	}, integrationTestTimeoutMs,
);

test(
	'Lists dependencies of the selected package', async () => {
		await diamond();
		const result = await runCli(root, [
			'list',
			'--reverse',
			'B',
		]);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('B@2.0.0\n└── D@4.0.0');
	}, integrationTestTimeoutMs,
);

test(
	'Abbreviates repeated dependency subtrees by default', async () => {
		await diamond(true);
		const result = await runCli(root, ['list', '--reverse']);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('A@1.0.0\n├── B@2.0.0\n│   └── D@4.0.0\n│       └── E@5.0.0\n└── C@3.0.0\n    └── D@4.0.0 ...');
	}, integrationTestTimeoutMs,
);

test(
	'Expands repeated dependency subtrees with --full', async () => {
		await diamond(true);
		const result = await runCli(root, [
			'list',
			'--reverse',
			'--full',
		]);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('A@1.0.0\n├── B@2.0.0\n│   └── D@4.0.0\n│       └── E@5.0.0\n└── C@3.0.0\n    └── D@4.0.0\n        └── E@5.0.0');
	}, integrationTestTimeoutMs,
);

test(
	'Reports an unknown package with an actionable CLI failure', async () => {
		await diamond();
		const result = await runCli(root, ['list', 'NON_EXISTENT']);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain('Package "NON_EXISTENT" not found in the workspace.');
	}, integrationTestTimeoutMs,
);

test(
	'Lists dependents by default', async () => {
		await diamond();
		const result = await runCli(root, ['list']);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('D@4.0.0\n├── B@2.0.0\n│   └── A@1.0.0\n└── C@3.0.0\n    └── A@1.0.0');
	}, integrationTestTimeoutMs,
);

test(
	'Marks a circular dependency without looping', async () => {
		await writePackage(
			root, 'X', '1.0.0', { Y: '*' },
		);
		await writePackage(
			root, 'Y', '2.0.0', { X: '*' },
		);
		const result = await runCli(root, ['list', '--reverse']);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('X@1.0.0\n└── Y@2.0.0\n    └── X@1.0.0 (circular)');
	}, integrationTestTimeoutMs,
);

test(
	'Orders tree roots and siblings by dependency order with alphabetical ties', async () => {
		await writePackage(root, 'Z');
		await writePackage(root, 'W');
		await writePackage(
			root, 'X', '1.0.0', {
				Y: '*',
				V: '*',
			},
		);
		await writePackage(root, 'V');
		await writePackage(
			root, 'Y', '1.0.0', { U: '*' },
		);
		await writePackage(root, 'U');
		const result = await runCli(root, ['list', '--reverse']);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('W@1.0.0\n\nX@1.0.0\n├── V@1.0.0\n└── Y@1.0.0\n    └── U@1.0.0\n\nZ@1.0.0');
	}, integrationTestTimeoutMs,
);

test(
	'Lists packages in the same dependency order reported and executed by for-each', async () => {
		await writePackage(
			root, 'Worker', '1.0.0', { Middle: '*' },
		);
		await writePackage(
			root, 'Middle', '1.0.0', { Lib: '*' },
		);
		await writePackage(root, 'Lib');
		await writePackage(root, 'Independent');
		await writePackage(
			root, 'App', '1.0.0', { Lib: '*' },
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
		const command = (process.platform === 'win32' ? '& ' : '') + '"' + process.execPath + '" "' + script + '"';
		const executed = await runCli(root, [
			'for-each',
			'--json',
			'--concurrency',
			'1',
			command,
		]);
		expect(executed.code).toBe(0);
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
	}, integrationTestTimeoutMs,
);
