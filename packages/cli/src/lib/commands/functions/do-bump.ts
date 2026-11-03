import { relative } from 'path';
import {
	bumpPackageVersion, previewBumpPackageVersion, type BumpVersionType,
} from '@package-pal/core';
import { InvalidArgumentError } from '../../output.ts';
import type { Flags } from '../bump.ts';
import { formatFileChanges } from './format-file-changes.ts';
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
	if (flags.dryRun && !process.stdin.isTTY && (!packageName || !type)) {
		throw new InvalidArgumentError('Dry-run output requires a package name and bump version type when input is not interactive.');
	}
	const {
		config, rootDir, adapter, packageData, packageGraphs, comparePackages,
	} = await loadWorkspace(flags);
	if (packageName && !packageGraphs.dependencies.has(packageName)) {
		throw new InvalidArgumentError(`Package '${packageName}' not found.`);
	}
	const previous = flags.json || flags.dryRun
		? new Map(packageData.map(pkg => [pkg.name, pkg.version]))
		: undefined;

	const isInteractive = !packageName || !type;

	packageName ??= await selectPackage(packageData);
	type ??= await selectBumpVersionType();

	let resolvedCascade = flags.cascade;
	if (isInteractive && resolvedCascade === undefined) {
		resolvedCascade = await selectCascadeBumpVersionType();
	}

	const options = {
		packageName,
		type,
		preId: flags.preid,
		exact: flags.exact,
		cascade: resolvedCascade,
		config,
		packageGraphs,
		adapter,
	};
	const preview = flags.dryRun ? await previewBumpPackageVersion(options) : undefined;
	const changedPackages = preview ? preview.packages : await bumpPackageVersion(options);
	const packages = previous
		? changedPackages.toSorted((a, b) => comparePackages(a.name, b.name)).map(pkg => ({
				name: pkg.name,
				path: relative(rootDir, pkg.path).replaceAll('\\', '/'),
				previousVersion: previous.get(pkg.name) ?? null,
				version: pkg.version ?? null,
			}))
		: undefined;
	if (preview) {
		const files = preview.files.map(file => ({
			...file,
			path: relative(rootDir, file.path).replaceAll('\\', '/'),
		}));
		if (!flags.json) process.stdout.write([
			`Dry run · bump ${packageName} ${type}`,
			'',
			formatFileChanges(files),
			'',
			`${String(files.length)} file${files.length === 1 ? '' : 's'} would change.`,
			...(preview.skippedHooks.length ? [`Skipped hooks: ${preview.skippedHooks.join(', ')}.`] : []),
			'',
		].join('\n'));
		return {
			dryRun: true,
			packages,
			files,
			skippedHooks: preview.skippedHooks,
		};
	}
	if (packages) return { packages };
};
