import { relative } from 'path';
import {
	getPackageGraphs, getPackageOrder, readPackageData, readPackagePalConfig,
} from '@package-pal/core';
import type {
	PackageData, PackageGraphs,
} from '@package-pal/core';
import { assertDefined } from '@package-pal/util';
import type { CommonFlags } from '../common.ts';
import { getAdapter } from './get-adapter.ts';

export const loadWorkspace = async ({
	config: overrideConfigPath, reverse = false,
}: CommonFlags & { reverse?: boolean }) => {
	const {
		config, rootDir,
	} = await readPackagePalConfig({ overrideConfigPath });
	const adapter = await getAdapter(
		config.adapter, rootDir, config.logger,
	);
	const scannedPackages = await readPackageData({
		config,
		rootDir,
		adapter,
	});
	const packageGraphs = getPackageGraphs({
		config,
		packageData: scannedPackages,
	});
	const packageOrder = getPackageOrder({
		config,
		packageGraphs,
		reverse,
	});
	const names = packageOrder.groups.flat().concat(packageOrder.circular);
	const positions = new Map(names.map((name, index) => [name, index]));
	const comparePackages = (a: string, b: string) => assertDefined(positions.get(a)) - assertDefined(positions.get(b));
	const packageData = names.map(name => assertDefined(packageGraphs.dependencies.get(name)).packageData);
	return {
		config,
		rootDir,
		adapter,
		packageData,
		packageGraphs,
		packageOrder,
		comparePackages,
	};
};

export const serializePackages = (
	packages: PackageData[], graphs: PackageGraphs, rootDir: string, comparePackages: (a: string, b: string) => number,
) => packages.map(pkg => ({
	name: pkg.name,
	version: pkg.version ?? null,
	path: relative(rootDir, pkg.path).replaceAll('\\', '/'),
	dependencies: [...graphs.dependencies.get(pkg.name)?.pointsToPackages ?? []].sort(comparePackages),
	dependents: [...graphs.dependents.get(pkg.name)?.pointsToPackages ?? []].sort(comparePackages),
}));
