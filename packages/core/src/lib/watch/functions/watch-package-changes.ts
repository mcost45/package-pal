import {
	watch, type WatchEventType,
} from 'fs';
import {
	dirname, join,
} from 'path';
import { styleText } from 'util';
import {
	assertDefined,
	getDeferredPromise,
	getStringMatcher,
	isDefined,
	normalisePath,
	runAsync,
} from '@package-pal/util';
import { getIgnoreGlobs } from '../../configuration/functions/get-ignore-globs.ts';
import type { ActivatedWatchConfig } from '../../configuration/types/activated-config.ts';
import type { Logger } from '../../configuration/types/logger.ts';
import { mergeGraphs } from '../../graph/functions/merge-graphs.ts';
import type { PackageGraph } from '../../graph/types/package-graph.ts';
import type { PackageGraphs } from '../../graph/types/package-graphs.ts';
import type { PackageData } from '../../package/types/package-data.ts';
import { runSubprocess } from '../../process/functions/run-subprocess.ts';
import { ExitState } from '../../process/types/exit-state.ts';
import { ChangeAction } from '../types/change-action.ts';
import { DedupePathsBy } from '../types/dedupe-paths-by.ts';
import type { PackageChanges } from '../types/package-changes.ts';
import { dedupeSharedPaths } from './dedupe-shared-paths.ts';
import { filterFilesModifiedSince } from './filter-files-modified-since.ts';
import { getChangeLogic } from './get-change-logic.ts';
import { normaliseWatchedFilePath } from './normalise-watched-file-path.ts';

const fileModifiedThresholdMs = 5000;

const onProcessPackage = async (
	packageGraphs: PackageGraphs,
	packageChanges: PackageChanges,
	watchConfig: ActivatedWatchConfig,
	determineAbortController: (reset: boolean) => AbortController,
	state: { lastProcessedSubgraph: PackageGraph | undefined },
	logger: Logger,
) => {
	const {
		action,
		changedPackageProcessOrder,
		changedPackageSubgraph,
	} = getChangeLogic(
		packageGraphs, packageChanges, state.lastProcessedSubgraph, watchConfig, logger,
	);
	const isRestart = action === ChangeAction.Restart;
	const isSequential = watchConfig.subprocess.concurrency === 1;
	const controller = determineAbortController(isRestart);
	const isCancelled = () => controller.signal.aborted;
	let failed = false;

	const onProcessFailure = (error?: unknown) => {
		if (failed || isCancelled()) return;
		failed = true;
		if (error) logger.error(error);
		logger.error('Processing failed.');
		logger.debug(styleText('dim', 'Aborting controller: process failed.'));
		controller.abort();
		state.lastProcessedSubgraph = undefined;
	};
	const runHookCommand = async (options: Parameters<typeof runSubprocess>[0]) => {
		const result = await runSubprocess(options);
		if (result.state === ExitState.Errored) onProcessFailure();
		return result.state === ExitState.Completed && !isCancelled();
	};

	if (action === ChangeAction.Ignore && packageChanges.size) {
		logger.info(`Changes detected; but were ignored due to 'partialProcessing: true'. Waiting for changes..`);
		return;
	}

	if (packageChanges.size) {
		logger.info(`${isRestart
			? 'Restarting processing'
			: 'Initiating partial processing'} ${
			isSequential
				? 'sequentially'
				: `in parallel${
					isDefined(watchConfig.subprocess.concurrency)
						? ` with concurrency ${watchConfig.subprocess.concurrency.toString()}`
						: ''
				}`
		}.`);

		state.lastProcessedSubgraph = state.lastProcessedSubgraph && !isRestart ? mergeGraphs(state.lastProcessedSubgraph, changedPackageSubgraph) : changedPackageSubgraph;
	}

	try {
		for (const group of changedPackageProcessOrder) {
			await runAsync(group.map(packageName => async () => {
				if (isCancelled()) return;
				const packageNode = assertDefined(packageGraphs.dependencies.get(packageName));
				const changedPaths = packageChanges.get(packageName) ?? [];
				const processPackageProps = {
					name: packageName,
					dir: packageNode.packageData.dir,
					filePaths: changedPaths,
					totalChanges: packageChanges,
					totalProcessOrder: changedPackageProcessOrder,
					signal: controller.signal,
				};
				const processPackageCwd = dirname(packageNode.packageData.path);
				const processPackageEnv = {
					PP_PACKAGE_NAME: packageName,
					PP_PACKAGE_DIR: processPackageProps.dir,
				};

				const beforeProcessPackageShellCommand = await watchConfig.hooks.onBeforeProcessPackage(processPackageProps);
				if (isCancelled()) return;
				if (beforeProcessPackageShellCommand) {
					if (!await runHookCommand({
						debugName: `before process ${packageName}`,
						shellCommand: beforeProcessPackageShellCommand,
						cwd: processPackageCwd,
						env: processPackageEnv,
						signal: controller.signal,
						logger,
					})) return;
				}

				const processPackageShellCommand = await watchConfig.hooks.onProcessPackage(processPackageProps);
				if (isCancelled()) return;
				if (processPackageShellCommand) {
					const longRunningOutputReadyText = watchConfig.subprocess.matchLongRunningOutputAsReady;
					const longRunningOutputErroredText = watchConfig.subprocess.matchLongRunningOutputAsErrored;
					const readyMatcher = longRunningOutputReadyText ? getStringMatcher(longRunningOutputReadyText) : undefined;
					const erroredMatcher = longRunningOutputErroredText ? getStringMatcher(longRunningOutputErroredText) : undefined;

					const {
						promise: packageReady, resolve: resolvePackageReady,
					} = getDeferredPromise();

					let ready = false;
					let errored = false;

					const exit = runSubprocess({
						debugName: `process ${packageName}`,
						shellCommand: processPackageShellCommand,
						cwd: processPackageCwd,
						env: processPackageEnv,
						signal: controller.signal,
						logger,
						onStdChunk: (chunk: string) => {
							if (!ready) {
								const matchedReadyText = readyMatcher?.push(chunk).matched();

								if (matchedReadyText) {
									ready = true;
									logger.debug(`'${packageName}' subprocess matched ready text '${matchedReadyText}'.`);
									resolvePackageReady();
								}
							}

							if (!errored) {
								const matchedErrorText = erroredMatcher?.push(chunk).matched();

								if (matchedErrorText) {
									logger.error(styleText('red', `'${packageName}' subprocess matched error text '${matchedErrorText}'.`));
									errored = true;

									void Promise.resolve(watchConfig.hooks.onProcessPackageError(processPackageProps)).then((processPackageErrorCommand) => {
										if (!processPackageErrorCommand) {
											onProcessFailure();
											return;
										}

										return runSubprocess({
											debugName: `after process ${packageName}`,
											shellCommand: processPackageErrorCommand,
											cwd: processPackageCwd,
											env: processPackageEnv,
											signal: controller.signal,
											logger,
										});
									})
										.then((result) => {
											if (result?.state === ExitState.Errored) {
												onProcessFailure();
											}
										})
										.catch(onProcessFailure);
								}
							}
						},
					}).then((result) => {
						if (result.state === ExitState.Errored) {
							onProcessFailure();
						}
					})
						.catch(onProcessFailure);

					await Promise.race([packageReady, exit]);
				}
				if (isCancelled()) return;

				const afterProcessPackageShellCommand = await watchConfig.hooks.onAfterProcessPackage(processPackageProps);
				if (isCancelled()) return;
				if (afterProcessPackageShellCommand) {
					if (!await runHookCommand({
						debugName: `after process ${packageName}`,
						shellCommand: afterProcessPackageShellCommand,
						cwd: processPackageCwd,
						env: processPackageEnv,
						signal: controller.signal,
						logger,
					})) return;
				}
			}), watchConfig.subprocess.concurrency);
			if (isCancelled()) return;
		}
		if (isCancelled()) return;

		const packagesReadyProps = {
			totalChanges: packageChanges,
			totalProcessOrder: changedPackageProcessOrder,
			signal: controller.signal,
		};

		const beforePackagesReadyShellCommand = await watchConfig.hooks.onBeforePackagesReady(packagesReadyProps);
		if (isCancelled()) return;
		if (beforePackagesReadyShellCommand) {
			if (!await runHookCommand({
				debugName: 'before packages ready',
				shellCommand: beforePackagesReadyShellCommand,
				signal: controller.signal,
				logger,
			})) return;
		}

		const packagesReadyShellCommand = await watchConfig.hooks.onPackagesReady(packagesReadyProps);
		if (isCancelled()) return;
		if (packagesReadyShellCommand) {
			if (!await runHookCommand({
				debugName: 'packages ready',
				shellCommand: packagesReadyShellCommand,
				signal: controller.signal,
				logger,
			})) return;
		}

		const afterPackagesReadyShellCommand = await watchConfig.hooks.onAfterPackagesReady(packagesReadyProps);
		if (isCancelled()) return;
		if (afterPackagesReadyShellCommand) {
			if (!await runHookCommand({
				debugName: 'after packages ready',
				shellCommand: afterPackagesReadyShellCommand,
				signal: controller.signal,
				logger,
			})) return;
		}
		if (packageChanges.size) logger.info('Processing completed.');
	} catch (error) {
		onProcessFailure(error);
	}
};

export const watchPackageChanges = (
	packageData: PackageData[],
	packageGraphs: PackageGraphs,
	watchConfig: ActivatedWatchConfig,
	rootDir: string,
	logger: Logger,
) => {
	const packageDataByPath = new Map(packageData.map(data => [data.path, data] as const));
	const dedupedRootPackageData = dedupeSharedPaths(Array.from(packageDataByPath.keys()), DedupePathsBy.Parent)
		.map(packagePath => assertDefined(packageDataByPath.get(packagePath)));
	logger.debug(styleText('dim', `Starting ${dedupedRootPackageData.length.toString()} watchers for ${packageData.length.toString()} packages.`));

	let closed = false;
	const state = { lastProcessedSubgraph: undefined as PackageGraph | undefined };
	let debounceTimeout: ReturnType<typeof setTimeout> | undefined;
	let startedDebounceMs: number | undefined;
	let controller: AbortController | undefined;
	const ignoreGlobs = watchConfig.ignore ? getIgnoreGlobs(watchConfig.ignore) : undefined;
	const changedPackagePaths = new Map<string, Set<string>>();

	const useController = (reset: boolean) => {
		if (controller && (reset || controller.signal.aborted)) {
			if (reset) {
				logger.debug(styleText('dim', 'Aborting controller: reset for new packages.'));
				controller.abort();
			}
			controller = undefined;
		}

		controller ??= new AbortController();
		return controller;
	};

	const onWatchEvent = ({
		watchPath, packageName, filePath, isInitial = false,
	}: {
		watchPath?: string;
		packageName?: string;
		event?: WatchEventType;
		filePath?: string | undefined;
		isInitial?: boolean;
	}) => {
		if (!isDefined(startedDebounceMs)) {
			startedDebounceMs = Date.now();
		}

		if (packageName && watchPath && filePath) {
			const changedPath = normalisePath(join(watchPath, normaliseWatchedFilePath(filePath)));
			if (ignoreGlobs?.some(glob => glob.match(changedPath))) {
				logger.debug(styleText('dim', `Ignoring change '${changedPath}' (matched ignore pattern).`));
				return;
			}

			logger.debug(styleText('dim', `Tracked change '${changedPath}'.`));
			const existingPaths = changedPackagePaths.get(packageName);
			if (existingPaths) {
				existingPaths.add(changedPath);
			} else {
				changedPackagePaths.set(packageName, new Set([changedPath]));
			}
		}

		if (debounceTimeout) {
			clearTimeout(debounceTimeout);
		}

		const debounceMs = isInitial ? 0 : watchConfig.debounceMs;
		debounceTimeout = setTimeout(() => {
			void (async () => {
				if (closed) {
					return;
				}

				const packageChanges: PackageChanges = new Map();
				for (const [packageName, paths] of changedPackagePaths) {
					const dedupedPaths = dedupeSharedPaths(Array.from(paths), DedupePathsBy.Child).sort();
					const processedPaths = await filterFilesModifiedSince(dedupedPaths, assertDefined(startedDebounceMs) - fileModifiedThresholdMs);
					if (processedPaths.length) {
						packageChanges.set(packageName, processedPaths);
					}
				}

				startedDebounceMs = undefined;
				changedPackagePaths.clear();

				if (!packageChanges.size && !isInitial) {
					return;
				}

				void onProcessPackage(
					packageGraphs,
					packageChanges,
					watchConfig,
					(reset: boolean) => useController(reset),
					state,
					logger,
				);
			})();
		}, debounceMs);
	};

	const watchers = dedupedRootPackageData.map(({
		name, path,
	}) => {
		const watchPath = dirname(path);

		return watch(
			watchPath, { recursive: true }, (event, filePath) => {
				onWatchEvent({
					watchPath,
					packageName: name,
					event,
					filePath: filePath ?? undefined,
				});
			},
		);
	});

	const closeWatchers = () => {
		watchers.forEach((watcher) => {
			watcher.close();
		});
		logger.debug(styleText('dim', 'Aborting controller: closing watchers.'));
		controller?.abort();
		closed = true;
	};

	process.on('SIGINT', () => {
		logger.debug(styleText('dim', 'Received SIGINT: closing watchers.'));
		closeWatchers();
		process.exit(0);
	});

	void Promise.resolve(watchConfig.hooks.onInit()).then(async (onInitShellCommand) => {
		if (onInitShellCommand) {
			await runSubprocess({
				debugName: `on init`,
				shellCommand: onInitShellCommand,
				signal: useController(false).signal,
				cwd: rootDir,
				logger,
			});
		}

		onWatchEvent({ isInitial: true });
	});

	return { close: () => {
		if (closed) {
			logger.debug(styleText('dim', 'Watchers already closed.'));
			return;
		}

		logger.debug(styleText('dim', 'Closing watchers.'));
		closeWatchers();
	} };
};
