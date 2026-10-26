import { relative } from 'path';
import {
	getPackageGraphs, readPackageData, readPackagePalConfig,
} from '@package-pal/core';
import type {
	PackageData, PackageGraphs,
} from '@package-pal/core';
import type { CommonFlags } from '../common.ts';
import { getAdapter } from './get-adapter.ts';

export const loadWorkspace = async ({ config: overrideConfigPath }: CommonFlags) => {
	const {
		config, rootDir,
	} = await readPackagePalConfig({ overrideConfigPath });
	const adapter = await getAdapter(
		config.adapter, rootDir, config.logger,
	);
	const packageData = await readPackageData({
		config,
		rootDir,
		adapter,
	});
	const packageGraphs = getPackageGraphs({
		config,
		packageData,
	});
	return {
		config,
		rootDir,
		adapter,
		packageData,
		packageGraphs,
	};
};

export const serializePackages = (
	packages: PackageData[], graphs: PackageGraphs, rootDir: string,
) => packages.map(pkg => ({
	name: pkg.name,
	version: pkg.version ?? null,
	path: relative(rootDir, pkg.path).replaceAll('\\', '/'),
	dependencies: [...graphs.dependencies.get(pkg.name)?.pointsToPackages ?? []].sort(),
	dependents: [...graphs.dependents.get(pkg.name)?.pointsToPackages ?? []].sort(),
}));
