import {
	mkdtempSync,
	rmSync,
} from 'fs';
import {
	join,
	resolve,
	sep,
} from 'path';
import {
	afterAll,
	beforeAll,
	expect,
	test,
} from 'bun:test';
import {
	dfsTraverseGraph,
	getPackageCircularDependencyPaths,
	getPackageGraphs,
	getPackageOrder,
	readPackagePalConfig,
} from '@package-pal/core';

const root = mkdtempSync(join(import.meta.dirname, 'temp-graph-'));
let config: Awaited<ReturnType<typeof readPackagePalConfig>>['config'];
beforeAll(async () => {
	const path = join(root, 'ppal.config.ts');
	await Bun.write(path, 'export default { logLevel: \'silent\' };');
	({ config } = await readPackagePalConfig({ overrideConfigPath: path }));
});
afterAll(() => {
	if (!resolve(root).startsWith(resolve(import.meta.dirname) + sep))
		throw new Error('Unexpected fixture path');
	rmSync(root, {
		recursive: true,
		force: true,
	});
});

const graphs = (dependencies: Readonly<Record<string, readonly string[] | undefined>>) => getPackageGraphs({
	config,
	packageData: Object.entries(dependencies).map(([name, localDependencies]) => ({
		name,
		localDependencies: [...(localDependencies ?? [])],
		path: join(
			root,
			name,
			'package.json',
		),
		dir: name,
		rawContent: '',
	})),
});

test('Orders a diamond dependency graph into parallelizable groups', () => {
	const packageGraphs = graphs({
		A: [],
		B: ['A'],
		C: ['A'],
		D: ['B', 'C'],
	});
	expect(getPackageOrder({
		config,
		packageGraphs,
	})).toEqual({
		groups: [
			['A'],
			['B', 'C'],
			['D'],
		],
		circular: [],
	});
});

test('Reports every package that cannot be ordered because of a cycle', () => {
	const packageGraphs = graphs({
		A: ['C'],
		B: ['A'],
		C: ['A', 'B'],
		Independent: [],
	});
	const order = getPackageOrder({
		config,
		packageGraphs,
	});
	expect(order.groups).toEqual([['Independent']]);
	expect(order.circular.toSorted()).toEqual([
		'A',
		'B',
		'C',
	]);
});

test.each([{
	dependencies: {
		A: ['B'],
		B: ['A'],
	},
	members: ['A', 'B'],
}, {
	dependencies: { A: ['A'] },
	members: ['A'],
}])('Reports a closed cycle involving $members', ({
	dependencies,
	members,
}) => {
	const packageGraphs = graphs(dependencies);
	const packageOrder = getPackageOrder({
		config,
		packageGraphs,
	});
	const paths = getPackageCircularDependencyPaths({
		config,
		packageGraphs,
		packageOrder,
	});
	expect(paths).toHaveLength(1);
	const path = paths[0] ?? [];
	expect(path[0]).toBe(path.at(-1));
	expect(path.slice(0, -1).toSorted()).toEqual([...members]);
});

test('Does not report cycles for shared acyclic dependencies', () => {
	const packageGraphs = graphs({
		A: ['B'],
		B: [],
		C: ['B'],
	});
	const packageOrder = getPackageOrder({
		config,
		packageGraphs,
	});
	expect(getPackageCircularDependencyPaths({
		config,
		packageGraphs,
		packageOrder,
	})).toEqual([]);
});

test('Traverses every reachable dependency once without including unrelated packages', () => {
	const packageGraphs = graphs({
		A: ['B', 'C'],
		B: ['D'],
		C: ['D'],
		D: [],
		Unrelated: [],
	});
	const result = Array.from(dfsTraverseGraph(packageGraphs.dependencies, 'A')).map(pkg => pkg.name);
	expect(result.toSorted()).toEqual([
		'A',
		'B',
		'C',
		'D',
	]);
	// Either sibling may come first; a depth-first walk finishes its branch before the other sibling.
	expect([[
		'A',
		'B',
		'D',
		'C',
	], [
		'A',
		'C',
		'D',
		'B',
	]]).toContainEqual(result);
});

test('Traverses a dependency subtree without including its parents', () => {
	const packageGraphs = graphs({
		A: ['B', 'C'],
		B: ['D'],
		C: [],
		D: [],
	});
	expect(Array.from(dfsTraverseGraph(packageGraphs.dependencies, 'B'))
		.map(pkg => pkg.name)
		.toSorted()).toEqual(['B', 'D']);
});
