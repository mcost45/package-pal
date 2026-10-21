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
		expect(result.code).not.toBe(0);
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
	'Lists larger dependency trees first and sorts equal roots alphabetically', async () => {
		await writePackage(root, 'Z');
		await writePackage(root, 'W');
		await writePackage(
			root, 'X', '1.0.0', { Y: '*' },
		);
		await writePackage(root, 'Y');
		const result = await runCli(root, ['list', '--reverse']);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe('X@1.0.0\n└── Y@1.0.0\n\nW@1.0.0\n\nZ@1.0.0');
	}, integrationTestTimeoutMs,
);
