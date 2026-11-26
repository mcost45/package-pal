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
import { getPackageExecutionGroups } from '../../graph/functions/get-package-execution-groups.ts';
import { runSubprocess } from '../../process/functions/run-subprocess.ts';
import { ExitState } from '../../process/types/exit-state.ts';
import { SubprocessError } from '../../process/types/subprocess-error.ts';
import type { BumpPackageVersionOptions } from '../../types/bump-package-version-options.ts';
import {
	BumpExecutionError,
	BumpPhase,
} from '../types/bump-execution-error.ts';
import type { PackageData } from '../types/package-data.ts';
import {
	defaultPackageVersion,
	getBumpedVersion,
} from './get-bumped-version.ts';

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

const createBumpPlan = async (options: BumpPackageVersionOptions) => {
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

	let groups = [[packageName]];
	if (cascade) {
		const affected = new Set(dfsTraverseGraph(packageGraphs.dependents, packageName, {
			shouldTraverse: name => !ignoredPackageNames.has(name),
		}).map(pkg => pkg.name));
		const order = generateTopologicalSortedGroups(packageGraphs.dependencies, logger);
		groups = getPackageExecutionGroups(order).map(group => group.filter(name => affected.has(name)))
			.filter(group => group.length);
	}

	const references = new Map<string, Map<string, string>>();
	const bumpGroups = groups.map(group => group.map((name) => {
		const data = assertDefined(packageGraphs.dependencies.get(name)).packageData;
		const previousVersion = data.version ?? defaultPackageVersion;
		const bumpType = name === packageName ? type : assertDefined(cascade);
		const version = getBumpedVersion(
			previousVersion,
			bumpType,
			preId,
		);
		if (!version) throw new Error(`Package '${name}' version '${previousVersion}' is invalid.`);

		for (const dependent of assertDefined(packageGraphs.dependents.get(name)).pointsToPackages) {
			if (ignoredPackageNames.has(dependent)) continue;
			const updates = references.get(dependent) ?? new Map<string, string>();
			updates.set(name, version);
			references.set(dependent, updates);
		}
		return {
			name,
			dir: data.dir,
			path: data.path,
			previousVersion,
			version,
			type: bumpType,
			isSourcePackage: name === packageName,
		};
	}));
	await adapter.validateBumpPlan(
		bumpGroups.flat(),
		[...packageGraphs.dependencies.values()].map(node => node.packageData),
		references,
	);
	return {
		exact,
		bumpGroups,
		references,
	};
};

export const bumpPackageVersion = async (options: BumpPackageVersionOptions, runHooks = true): Promise<PackageData[]> => {
	const {
		exact,
		bumpGroups,
		references,
	} = await createBumpPlan(options);
	const {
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
	const updateReferences = async (data: PackageData) => {
		for (const [dependency, version] of references.get(data.name) ?? []) {
			if (await adapter.bumpDependencyVersion(
				data,
				dependency,
				version,
				exact,
				logger,
			)) changedPackages.add(data);
		}
	};
	try {
		for (const group of bumpGroups) {
			phase = BumpPhase.Writing;
			await runAsync(group.map(planned => async () => {
				const data: PackageData = assertDefined(packageGraphs.dependencies.get(planned.name)).packageData;
				attemptedPackages.add(data.name);
				if (cascade) await updateReferences(data);
				logger.debug(styleText('dim', `Bumping '${data.name}' (${planned.type}): ${planned.previousVersion} → ${planned.version}`));
				await adapter.bumpOwnVersion(
					data,
					planned.version,
					logger,
				);
				data.version = planned.version;
				changedPackages.add(data);
			}), dependentWriteConcurrency);
			if (!cascade) {
				await runAsync([...references.keys()].map(name => async () => {
					attemptedPackages.add(name);
					await updateReferences(assertDefined(packageGraphs.dependencies.get(name)).packageData);
				}), dependentWriteConcurrency);
			}
			phase = BumpPhase.PackageHooks;
			if (runHooks) await runBumpPackageHooks(
				bump,
				group,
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
