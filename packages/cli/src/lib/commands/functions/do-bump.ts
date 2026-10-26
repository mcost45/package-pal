import { relative } from 'path';
import {
	bumpPackageVersion, type BumpVersionType,
} from '@package-pal/core';
import { InvalidArgumentError } from '../../output.ts';
import type { Flags } from '../bump.ts';
import { loadWorkspace } from './load-workspace.ts';
import { selectBumpVersionType } from './select-bump-version-type.ts';
import { selectCascadeBumpVersionType } from './select-cascade-bump-version-type.ts';
import { selectPackage } from './select-package.ts';

export default async (
	flags: Flags,
	packageName?: string,
	type?: BumpVersionType,
) => {
	if (flags.json && (!packageName || !type)) {
		throw new InvalidArgumentError('JSON output requires a package name and bump version type.');
	}
	const {
		config, rootDir, adapter, packageData, packageGraphs,
	} = await loadWorkspace(flags);
	if (packageName && !packageGraphs.dependencies.has(packageName)) {
		throw new InvalidArgumentError(`Package '${packageName}' not found.`);
	}
	const previous = flags.json
		? new Map(packageData.map(pkg => [pkg.name, {
				version: pkg.version,
				rawContent: pkg.rawContent,
			}]))
		: undefined;

	const isInteractive = !packageName || !type;

	packageName ??= await selectPackage(packageData);
	type ??= await selectBumpVersionType();

	let resolvedCascade = flags.cascade;
	if (isInteractive && resolvedCascade === undefined) {
		resolvedCascade = await selectCascadeBumpVersionType();
	}

	await bumpPackageVersion({
		packageName,
		type,
		preId: flags.preid,
		exact: flags.exact,
		cascade: resolvedCascade,
		config,
		packageGraphs,
		adapter,
	});
	if (previous) return { packages: packageData.filter(pkg => previous.get(pkg.name)?.rawContent !== pkg.rawContent || previous.get(pkg.name)?.version !== pkg.version).map(pkg => ({
		name: pkg.name,
		path: relative(rootDir, pkg.path).replaceAll('\\', '/'),
		previousVersion: previous.get(pkg.name)?.version ?? null,
		version: pkg.version ?? null,
	})) };
};
