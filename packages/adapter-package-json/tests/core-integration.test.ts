import {
	mkdtempSync,
	rmSync,
} from 'fs';
import {
	join,
	resolve,
	sep,
} from 'path';
import type { Config } from '@package-pal/core';
import {
	bumpPackageVersion,
	BumpExecutionError,
	BumpPhase,
	getPackageGraphs,
	readPackageData,
	readPackagePalConfig,
} from '@package-pal/core';
import {
	afterEach,
	beforeEach,
	expect,
	test,
} from 'bun:test';
import { PackageJsonAdapter } from '@package-pal/adapter-package-json';

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(import.meta.dirname, 'temp-core-'));
});
afterEach(() => {
	if (!resolve(root).startsWith(resolve(import.meta.dirname) + sep))
		throw new Error('Unexpected fixture path');
	rmSync(root, {
		recursive: true,
		force: true,
	});
});

const writePackage = (
	dir: string,
	name: string,
	version: string,
	dependencies: Record<string, string> = {},
) => Bun.write(join(
	root,
	dir,
	'package.json',
), JSON.stringify({
	name,
	version,
	dependencies,
}));

const load = async (options: Config = {}) => {
	const path = join(root, 'ppal.config.ts');
	await Bun.write(path, 'export default '
	+ JSON.stringify({
		logLevel: 'silent',
		packages: options.packages ?? '*',
	}));
	const { config: loaded } = await readPackagePalConfig({ overrideConfigPath: path });
	// Each caller owns its hook configuration; do not mutate shared loaded defaults.
	const config = {
		...loaded,
		bump: {
			...loaded.bump,
			ignore: options.bump?.ignore ?? '',
			hooks: { ...loaded.bump.hooks },
		},
	};
	const adapter = new PackageJsonAdapter();
	const packageData = await readPackageData({
		config,
		rootDir: root,
		adapter,
	});
	return {
		config,
		adapter,
		packageGraphs: getPackageGraphs({
			config,
			packageData,
		}),
	};
};

const readVersions = async () => (await Array.fromAsync(new PackageJsonAdapter().scanPackages(
	['*'],
	undefined,
	root,
)))
	.map(pkg => ({
		name: pkg.name,
		version: pkg.version,
	}))
	.toSorted((a, b) => a.name.localeCompare(b.name));

test('Loads packages sorted by their declared names rather than directory names', async () => {
	await writePackage(
		'first',
		'zeta',
		'1.0.0',
	);
	await writePackage(
		'last',
		'alpha',
		'2.0.0',
	);
	const {
		config,
		adapter,
	} = await load();
	expect((
		await readPackageData({
			config,
			adapter,
			rootDir: root,
		})
	).map(pkg => pkg.name)).toEqual(['alpha', 'zeta']);
});

test('Rejects duplicate package names and identifies both manifests', async () => {
	await writePackage(
		'one',
		'shared',
		'1.0.0',
	);
	await writePackage(
		'two',
		'shared',
		'2.0.0',
	);
	expect(load()).rejects.toThrow(`Duplicate package name 'shared' found in multiple manifests: '${join(root, 'one/package.json').replaceAll('\\', '/')}' and '${join(root, 'two/package.json').replaceAll('\\', '/')}'.`);
});

test('Loads each package once when configured patterns overlap', async () => {
	await writePackage(
		'b',
		'beta',
		'1.0.0',
	);
	await writePackage(
		'a',
		'alpha',
		'1.0.0',
	);
	await writePackage(
		'c',
		'gamma',
		'1.0.0',
	);
	const {
		config,
		adapter,
	} = await load({packages: [
		'*',
		'{a,b}',
		'a',
	]});
	expect((
		await readPackageData({
			config,
			adapter,
			rootDir: root,
		})
	).map(pkg => pkg.name)).toEqual([
		'alpha',
		'beta',
		'gamma',
	]);
});

test('Cascades version bumps through transitive dependents and updates their ranges', async () => {
	await writePackage(
		'A',
		'A',
		'1.0.0',
	);
	await writePackage(
		'B',
		'B',
		'2.0.0',
		{ A: '^1.0.0' },
	);
	await writePackage(
		'C',
		'C',
		'3.0.0',
		{ B: '~2.0.0' },
	);
	await bumpPackageVersion({
		...(await load()),
		packageName: 'A',
		type: 'major',
		cascade: 'minor',
	});
	expect(await readVersions()).toEqual([
		{
			name: 'A',
			version: '2.0.0',
		},
		{
			name: 'B',
			version: '2.1.0',
		},
		{
			name: 'C',
			version: '3.1.0',
		},
	]);
	// Manifest ranges are consumed by package managers, independently of PackagePal's scan result.
	expect(await Bun.file(join(root, 'B/package.json')).json()).toMatchObject({ dependencies: { A: '^2.0.0' } });
	expect(await Bun.file(join(root, 'C/package.json')).json()).toMatchObject({ dependencies: { B: '~2.1.0' } });
});

test('Cascades through circular dependents without skipping either package', async () => {
	await writePackage(
		'A',
		'A',
		'1.0.0',
		{ B: '^2.0.0' },
	);
	await writePackage(
		'B',
		'B',
		'2.0.0',
		{ A: '^1.0.0' },
	);
	await bumpPackageVersion({
		...(await load()),
		packageName: 'A',
		type: 'minor',
		cascade: 'patch',
		exact: true,
	});
	expect(await readVersions()).toEqual([{
		name: 'A',
		version: '1.1.0',
	}, {
		name: 'B',
		version: '2.0.1',
	}]);
	expect(await Bun.file(join(root, 'A/package.json')).json()).toMatchObject({ dependencies: { B: '2.0.1' } });
	expect(await Bun.file(join(root, 'B/package.json')).json()).toMatchObject({ dependencies: { A: '1.1.0' } });
});

test('Provides version context to configured bump hooks', async () => {
	await writePackage(
		'A',
		'A',
		'1.0.0',
	);
	await writePackage(
		'B',
		'B',
		'2.0.0',
		{ A: '^1.0.0' },
	);
	const options = await load();
	const bumped: unknown[] = [];
	const readyOrders: string[][][] = [];
	options.config.bump.hooks.onProcessPackage = (props) => {
		bumped.push({
			name: props.name,
			previousVersion: props.previousVersion,
			version: props.version,
			type: props.type,
			totalBumpOrder: props.totalBumpOrder,
		});
	};
	options.config.bump.hooks.onPackagesReady = (props) => {
		readyOrders.push(props.totalBumpOrder);
	};
	await bumpPackageVersion({
		...options,
		packageName: 'A',
		type: 'minor',
		cascade: 'patch',
	});
	expect(bumped).toEqual([{
		name: 'A',
		previousVersion: '1.0.0',
		version: '1.1.0',
		type: 'minor',
		totalBumpOrder: [['A'], ['B']],
	}, {
		name: 'B',
		previousVersion: '2.0.0',
		version: '2.0.1',
		type: 'patch',
		totalBumpOrder: [['A'], ['B']],
	}]);
	expect(readyOrders).toEqual([[['A'], ['B']]]);
});

test('Makes each bumped group available to hooks before changing the next group', async () => {
	await writePackage(
		'A',
		'A',
		'1.0.0',
	);
	await writePackage(
		'B',
		'B',
		'2.0.0',
		{ A: '^1.0.0' },
	);
	const options = await load();
	const observed: unknown[] = [];
	options.config.bump.hooks.onProcessPackage = async ({ name }) => {
		observed.push({
			name,
			versions: await readVersions(),
		});
	};
	await bumpPackageVersion({
		...options,
		packageName: 'A',
		type: 'minor',
		cascade: 'patch',
	});
	expect(observed).toEqual([{
		name: 'A',
		versions: [{
			name: 'A',
			version: '1.1.0',
		}, {
			name: 'B',
			version: '2.0.0',
		}],
	}, {
		name: 'B',
		versions: [{
			name: 'A',
			version: '1.1.0',
		}, {
			name: 'B',
			version: '2.0.1',
		}],
	}]);
});

test('Reports partial cascade progress when a hook fails and leaves later groups untouched', async () => {
	await writePackage(
		'A',
		'A',
		'1.0.0',
	);
	await writePackage(
		'B',
		'B',
		'2.0.0',
		{ A: '^1.0.0' },
	);
	const options = await load();
	const cause = new Error('hook failed');
	options.config.bump.hooks.onProcessPackage = () => {
		throw cause;
	};
	const failure: unknown = await bumpPackageVersion({
		...options,
		packageName: 'A',
		type: 'minor',
		cascade: 'patch',
	}).catch((error: unknown) => error);
	expect(failure).toBeInstanceOf(BumpExecutionError);
	if (!(failure instanceof BumpExecutionError))
		throw new Error('Expected an observable bump execution error');
	expect(failure.phase).toBe(BumpPhase.PackageHooks);
	expect(failure.cause).toBe(cause);
	expect(failure.changedPackages.map(pkg => pkg.name)).toEqual(['A']);
	expect(await readVersions()).toEqual([{
		name: 'A',
		version: '1.1.0',
	}, {
		name: 'B',
		version: '2.0.0',
	}]);
});

test('Stops a cascade at an ignored package', async () => {
	await writePackage(
		'A',
		'A',
		'1.0.0',
	);
	await writePackage(
		'B',
		'B',
		'2.0.0',
		{ A: '^1.0.0' },
	);
	await writePackage(
		'C',
		'C',
		'3.0.0',
		{ B: '^2.0.0' },
	);
	const beforeB = await Bun.file(join(root, 'B/package.json')).text();
	const beforeC = await Bun.file(join(root, 'C/package.json')).text();
	await bumpPackageVersion({
		...(await load({ bump: { ignore: '**/B/package.json' } })),
		packageName: 'A',
		type: 'major',
		cascade: 'patch',
	});
	expect(await readVersions()).toEqual([
		{
			name: 'A',
			version: '2.0.0',
		},
		{
			name: 'B',
			version: '2.0.0',
		},
		{
			name: 'C',
			version: '3.0.0',
		},
	]);
	expect(await Bun.file(join(root, 'B/package.json')).text()).toBe(beforeB);
	expect(await Bun.file(join(root, 'C/package.json')).text()).toBe(beforeC);
});

test('Rejects a direct bump of an ignored package without modifying it', async () => {
	await writePackage(
		'A',
		'A',
		'1.0.0',
	);
	expect(bumpPackageVersion({
		...(await load({ bump: { ignore: '**/A/package.json' } })),
		packageName: 'A',
		type: 'minor',
	})).rejects.toThrow('Package \'A\' matches bump.ignore and cannot be bumped.');
	expect(await readVersions()).toEqual([{
		name: 'A',
		version: '1.0.0',
	}]);
});
