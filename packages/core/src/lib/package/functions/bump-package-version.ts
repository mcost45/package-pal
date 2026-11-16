import { dirname } from 'path';
import { styleText } from 'util';
import {
	assertDefined,
	isDefined,
	normalisePath,
	runAsync,
} from '@package-pal/util';
import type { Glob } from 'bun';
import { getIgnoreGlobs } from '../../configuration/functions/get-ignore-globs.ts';
import type { ActivatedBumpConfig } from '../../configuration/types/activated-config.ts';
import type {
	BumpPackage,
	BumpPackageCallbackProps,
} from '../../configuration/types/bump-package-callback-props.ts';
import { dfsTraverseGraph } from '../../graph/functions/dfs-traverse-graph.ts';
import { generateTopologicalSortedGroups } from '../../graph/functions/generate-topological-sorted-groups.ts';
import { runSubprocess } from '../../process/functions/run-subprocess.ts';
import { ExitState } from '../../process/types/exit-state.ts';
import { SubprocessError } from '../../process/types/subprocess-error.ts';
import type { BumpPackageVersionOptions } from '../../types/bump-package-version-options.ts';
import type { BumpVersionType } from '../../types/bump-version-type.ts';
import {
	BumpExecutionError,
	BumpPhase,
} from '../types/bump-execution-error.ts';
import type { PackageData } from '../types/package-data.ts';
import { getBumpedVersion } from './get-bumped-version.ts';

const dependentWriteConcurrency = 20;

type BumpHookSubprocessOptions = Omit<Parameters<typeof runSubprocess>[0], 'debugName' | 'shellCommand'>;

const runBumpHookCommand = async (
	debugName: string,
	shellCommand: string | undefined,
	options: BumpHookSubprocessOptions,
) => {
	options.signal?.throwIfAborted();
	if (!shellCommand) {
		return;
	}

	const result = await runSubprocess({
		...options,
		debugName,
		shellCommand,
	});
	options.signal?.throwIfAborted();
	if (result.state === ExitState.Errored) {
		throw new SubprocessError(`Bump hook '${debugName}' failed.`, result.exitCode);
	}
};

const toShellCommand = (value: unknown): string | undefined => {
	return typeof value === 'string' ? value : undefined;
};

const isIgnoredPackage = (packageData: Readonly<PackageData>, ignoreGlobs: readonly Glob[]) => {
	const normalisedPath = normalisePath(packageData.path);
	const normalisedDir = normalisePath(packageData.dir);
	return ignoreGlobs.some(glob => glob.match(normalisedPath) || glob.match(normalisedDir));
};

const getBumpHookProps = (bumpGroups: BumpPackage[][]) => {
	return {
		totalBumps: new Map(bumpGroups.flat().map(bump => [bump.name, bump])),
		totalBumpOrder: bumpGroups.map(group => group.map(bump => bump.name)),
	};
};

const runBumpPackageHooks = async (
	bumpConfig: ActivatedBumpConfig,
	bumpGroup: BumpPackage[],
	allBumpGroups: BumpPackage[][],
	logger: BumpPackageVersionOptions['config']['logger'],
) => {
	const {
		totalBumps,
		totalBumpOrder,
	} = getBumpHookProps(allBumpGroups);
	const controller = new AbortController();
	await runAsync(
		bumpGroup.map(bump => async () => {
			try {
				const props: BumpPackageCallbackProps = {
					...bump,
					totalBumps,
					totalBumpOrder,
				};
				const env = {
					PP_PACKAGE_NAME: bump.name,
					PP_PACKAGE_DIR: bump.dir,
					PP_PACKAGE_PATH: bump.path,
					PP_PACKAGE_VERSION: bump.version,
					PP_PACKAGE_PREVIOUS_VERSION: bump.previousVersion,
					PP_PACKAGE_BUMP_TYPE: bump.type,
				};
				const hooks = [
					[bumpConfig.hooks.onBeforeProcessPackage, `before bump ${bump.name}`],
					[bumpConfig.hooks.onProcessPackage, `bump ${bump.name}`],
					[bumpConfig.hooks.onAfterProcessPackage, `after bump ${bump.name}`],
				] as const;
				for (const [hook, name] of hooks) {
					controller.signal.throwIfAborted();
					await runBumpHookCommand(
						name,
						toShellCommand(await hook(props)),
						{
							cwd: dirname(bump.path),
							env,
							logger,
							signal: controller.signal,
						},
					);
				}
			} catch (error) {
				controller.abort();
				throw error;
			}
		}),
		bumpConfig.subprocess.concurrency,
		controller.signal,
	);
};
const runBumpReadyHooks = async (
	bumpConfig: ActivatedBumpConfig,
	bumpGroups: BumpPackage[][],
	logger: BumpPackageVersionOptions['config']['logger'],
) => {
	const {
		totalBumps,
		totalBumpOrder,
	} = getBumpHookProps(bumpGroups);

	const readyProps = {
		totalBumps,
		totalBumpOrder,
	};
	await runBumpHookCommand(
		'before bump packages ready',
		toShellCommand(await bumpConfig.hooks.onBeforePackagesReady(readyProps)),
		{ logger },
	);
	await runBumpHookCommand(
		'bump packages ready',
		toShellCommand(await bumpConfig.hooks.onPackagesReady(readyProps)),
		{ logger },
	);
	await runBumpHookCommand(
		'after bump packages ready',
		toShellCommand(await bumpConfig.hooks.onAfterPackagesReady(readyProps)),
		{ logger },
	);
};

const createBumpPackage = (packageName: string, options: {
	dir: string;
	path: string;
	previousVersion: string;
	version: string;
	type: BumpVersionType;
	isSourcePackage: boolean;
}): BumpPackage => ({
	name: packageName,
	dir: options.dir,
	path: options.path,
	previousVersion: options.previousVersion,
	version: options.version,
	type: options.type,
	isSourcePackage: options.isSourcePackage,
});

const createBumpPlan = (options: BumpPackageVersionOptions) => {
	const exact = isDefined(options.exact) ? options.exact : options.config.version.exact;
	const preId = isDefined(options.preId) ? options.preId : options.config.version.preId;
	const {
		packageName,
		type,
		cascade,
		packageGraphs,
		adapter,
		config: {
			bump,
			logger,
		},
	} = options;

	logger.debug(styleText('dim', `Bumping package '${packageName}'...`));
	const packageNode = packageGraphs.dependencies.get(packageName);
	if (!packageNode) {
		throw new Error(`Package '${packageName}' not found.`);
	}

	const ignoreGlobs = getIgnoreGlobs(bump.ignore);
	const ignoredPackageNames = !ignoreGlobs
		? new Set<string>()
		: new Set(Array.from(packageGraphs.dependencies.values())
				.filter(node => isIgnoredPackage(node.packageData, ignoreGlobs))
				.map(node => node.packageData.name));
	if (ignoredPackageNames.has(packageName)) {
		throw new Error(`Package '${packageName}' matches bump.ignore and cannot be bumped.`);
	}

	const traversed: PackageData[] = Array.from(dfsTraverseGraph(
		packageGraphs.dependents,
		packageName,
		{shouldTraverse: (name) => {
			if (ignoredPackageNames.has(name)) {
				logger.debug(styleText('dim', `Ignoring bump cascade through '${name}' (matched bump.ignore).`));
				return false;
			}
			return true;
		}},
	));

	const packageNamesToBump = new Set(traversed.map(pkg => pkg.name));
	const dependentsToBump = traversed.filter(pkg => pkg.name !== packageName);
	const bumpGroups: BumpPackage[][] = [];

	if (cascade) {
		const sortedGroupsObj = generateTopologicalSortedGroups(packageGraphs.dependencies, logger);
		const packagesToProcessInOrder = sortedGroupsObj.groups
			.map(group => group.filter(name => packageNamesToBump.has(name)))
			.filter(group => group.length > 0);
		const circularPackagesToProcess = sortedGroupsObj.circular.filter(name => packageNamesToBump.has(name));
		if (circularPackagesToProcess.length > 0) {
			packagesToProcessInOrder.push(circularPackagesToProcess);
		}

		for (const packageGroup of packagesToProcessInOrder) {
			const groupBumps: BumpPackage[] = [];

			for (const currentPackageName of packageGroup) {
				const node = packageGraphs.dependencies.get(currentPackageName);
				if (!node) {
					continue;
				}

				const currentVersion = node.packageData.version ?? '1.0.0';
				const bumpType = currentPackageName === packageName ? type : cascade;
				const nextVersion = getBumpedVersion(
					currentVersion,
					bumpType,
					preId,
				);

				if (!nextVersion) {
					throw new Error(`Package '${currentPackageName}' version '${currentVersion}' is invalid.`);
				}

				groupBumps.push(createBumpPackage(currentPackageName, {
					dir: node.packageData.dir,
					path: node.packageData.path,
					previousVersion: currentVersion,
					version: nextVersion,
					type: bumpType,
					isSourcePackage: currentPackageName === packageName,
				}));
			}

			if (groupBumps.length > 0) {
				bumpGroups.push(groupBumps);
			}
		}
	} else {
		const currentVersion = packageNode.packageData.version ?? '1.0.0';
		const bumpedVersion = getBumpedVersion(
			currentVersion,
			type,
			preId,
		);
		if (!bumpedVersion) {
			throw new Error(`Package '${packageName}' version '${currentVersion}' is invalid.`);
		}

		const sourceBump = createBumpPackage(packageName, {
			dir: packageNode.packageData.dir,
			path: packageNode.packageData.path,
			previousVersion: currentVersion,
			version: bumpedVersion,
			type,
			isSourcePackage: true,
		});
		bumpGroups.push([sourceBump]);
	}
	adapter.validateBumpPlan(bumpGroups.flat(), [...packageGraphs.dependencies.values()].map(node => node.packageData));
	return {
		exact,
		bumpGroups,
		dependentsToBump,
	};
};

export const bumpPackageVersion = async (options: BumpPackageVersionOptions, runHooks = true): Promise<PackageData[]> => {
	const {
		exact,
		bumpGroups,
		dependentsToBump,
	} = createBumpPlan(options);
	const {
		packageName,
		cascade,
		packageGraphs,
		adapter,
		config: {
			bump,
			logger,
		},
	} = options;
	const changedPackages = new Set<PackageData>();
	const attemptedPackages = new Set<string>();
	let phase: BumpPhase = BumpPhase.Writing;
	try {
		if (cascade) {
			const bumpedVersionsMap = new Map<string, string>();

			for (const groupBumps of bumpGroups) {
				phase = BumpPhase.Writing;
				const groupBumpedVersionsMap = new Map(groupBumps.map(bumpPackage => [bumpPackage.name, bumpPackage.version]));
				for (const [currentPackageName, nextVersion] of groupBumpedVersionsMap) {
					bumpedVersionsMap.set(currentPackageName, nextVersion);
				}

				await runAsync(groupBumps.map(bumpPackage => async () => {
					attemptedPackages.add(bumpPackage.name);
					const node = packageGraphs.dependencies.get(bumpPackage.name);
					if (!node) {
						return;
					}

					for (const depName of node.packageData.localDependencies ?? []) {
						const newlyBumpedVersion = bumpedVersionsMap.get(depName);
						if (newlyBumpedVersion) {
							const updated = await adapter.bumpDependencyVersion(
								node.packageData,
								depName,
								newlyBumpedVersion,
								exact,
								logger,
							);
							if (updated) changedPackages.add(node.packageData);
						}
					}

					logger.debug(styleText('dim', `Bumping '${bumpPackage.name}' (${bumpPackage.type}): ${bumpPackage.previousVersion} → ${bumpPackage.version}`));
					await adapter.bumpOwnVersion(
						node.packageData,
						bumpPackage.version,
						logger,
					);

					(node.packageData as { version?: string }).version = bumpPackage.version;
					changedPackages.add(node.packageData);
				}), dependentWriteConcurrency);

				phase = BumpPhase.PackageHooks;
				if (runHooks) await runBumpPackageHooks(
					bump,
					groupBumps,
					bumpGroups,
					logger,
				);
			}
		} else {
			const sourceBump = assertDefined(assertDefined(bumpGroups[0])[0]);
			const sourcePackage = assertDefined(packageGraphs.dependencies.get(packageName)).packageData;
			attemptedPackages.add(packageName);
			logger.debug(styleText('dim', `Bumping '${packageName}' (${sourceBump.type}): ${sourceBump.previousVersion} → ${sourceBump.version}`));
			await adapter.bumpOwnVersion(
				sourcePackage,
				sourceBump.version,
				logger,
			);
			(sourcePackage as { version?: string }).version = sourceBump.version;
			changedPackages.add(sourcePackage);

			const dependentWriteTasks: (() => Promise<void>)[] = [];
			for (const dependent of dependentsToBump) {
				dependentWriteTasks.push(async () => {
					attemptedPackages.add(dependent.name);
					const updated = await adapter.bumpDependencyVersion(
						dependent,
						packageName,
						sourceBump.version,
						exact,
						logger,
					);
					if (updated) {
						changedPackages.add(dependent);
						logger.debug(styleText('dim', `Updated dependency '${packageName}' in '${dependent.name}'.`));
					}
				});
			}

			await runAsync(dependentWriteTasks, dependentWriteConcurrency);

			phase = BumpPhase.PackageHooks;
			if (runHooks) await runBumpPackageHooks(
				bump,
				[sourceBump],
				bumpGroups,
				logger,
			);
		}

		phase = BumpPhase.ReadyHooks;
		if (runHooks) await runBumpReadyHooks(
			bump,
			bumpGroups,
			logger,
		);
		phase = BumpPhase.Completed;
		return [...changedPackages];
	} catch (error) {
		throw new BumpExecutionError(
			error,
			phase,
			[...changedPackages],
			[...attemptedPackages],
		);
	}
};
