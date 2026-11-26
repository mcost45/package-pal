import { dirname } from 'path';
import {
	assertDefined,
	runAsync,
} from '@package-pal/util';
import type { ActivatedWatchConfig } from '../../configuration/types/activated-config.ts';
import type { Logger } from '../../configuration/types/logger.ts';
import type { PackageGraphs } from '../../graph/types/package-graphs.ts';
import { runSubprocess } from '../../process/functions/run-subprocess.ts';
import { ExitState } from '../../process/types/exit-state.ts';
import { SubprocessError } from '../../process/types/subprocess-error.ts';
import type { PackageChanges } from '../types/package-changes.ts';
import type { WatchSession } from '../types/watch-session.ts';
import { runWatchProcess } from './run-watch-process.ts';

export const processWatchChanges = async (
	graphs: PackageGraphs,
	changes: PackageChanges,
	order: string[][],
	session: WatchSession,
	config: ActivatedWatchConfig,
	logger: Logger,
) => {
	const signal = session.controller.signal;
	const isCancelled = () => signal.aborted;
	const runHook = async (
		command: unknown,
		debugName: string,
		cwd?: string,
		env?: Record<string, string>,
	) => {
		await session.waitForRecovery();
		if (isCancelled() || typeof command !== 'string' || !command) return;
		const result = await session.track(runSubprocess({
			debugName,
			shellCommand: command,
			signal,
			cwd,
			env,
			logger,
		}));
		if (result.state === ExitState.Errored)
			throw new SubprocessError(`Watch hook '${debugName}' failed.`, result.exitCode);
	};
	try {
		for (const group of order) for (const name of group) session.processing.add(name);
		for (const group of order) {
			await runAsync(
				group.map(name => async () => {
					try {
						if (isCancelled()) return;
						const node = assertDefined(graphs.dependencies.get(name));
						const props = {
							name,
							dir: node.packageData.dir,
							filePaths: changes.get(name) ?? [],
							totalChanges: changes,
							totalProcessOrder: order,
							signal,
						};
						const cwd = dirname(node.packageData.path);
						const env = {
							PP_PACKAGE_NAME: name,
							PP_PACKAGE_DIR: props.dir,
						};
						await runHook(
							await config.hooks.onBeforeProcessPackage(props),
							`before process ${name}`,
							cwd,
							env,
						);
						if (isCancelled()) return;
						const command = await config.hooks.onProcessPackage(props);
						if (isCancelled()) return;
						if (command)
							await runWatchProcess(
								name,
								{
									debugName: `process ${name}`,
									shellCommand: command,
									cwd,
									env,
									logger,
								},
								session,
								config.subprocess.matchLongRunningOutputAsReady,
								config.subprocess.matchLongRunningOutputAsErrored,
								() => config.hooks.onProcessPackageError(props),
							);
						await session.waitForRecovery();
						if (isCancelled()) return;
						await runHook(
							await config.hooks.onAfterProcessPackage(props),
							`after process ${name}`,
							cwd,
							env,
						);
					} catch (error) {
						session.fail(error);
					} finally {
						session.processing.delete(name);
					}
				}),
				config.subprocess.concurrency,
				signal,
			);
			if (isCancelled()) return;
		}
		const props = {
			totalChanges: changes,
			totalProcessOrder: order,
			signal,
		};
		const readyHooks = [
			[config.hooks.onBeforePackagesReady, 'before packages ready'],
			[config.hooks.onPackagesReady, 'packages ready'],
			[config.hooks.onAfterPackagesReady, 'after packages ready'],
		] as const;
		for (const [hook, name] of readyHooks) {
			await session.waitForRecovery();
			if (isCancelled()) return;
			await runHook(await hook(props), name);
		}
		if (!isCancelled() && changes.size) logger.info('Processing completed.');
	} catch (error) {
		if (!isCancelled()) session.fail(error);
	}
};
