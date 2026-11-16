import { watch } from 'fs';
import {
	dirname,
	join,
} from 'path';
import {
	assertDefined,
	getDeferredPromise,
	noOp,
	normalisePath,
} from '@package-pal/util';
import { getIgnoreGlobs } from '../../configuration/functions/get-ignore-globs.ts';
import type { ActivatedWatchConfig } from '../../configuration/types/activated-config.ts';
import type { Logger } from '../../configuration/types/logger.ts';
import { mergeGraphs } from '../../graph/functions/merge-graphs.ts';
import type { PackageGraphs } from '../../graph/types/package-graphs.ts';
import type { PackageData } from '../../package/types/package-data.ts';
import { runSubprocess } from '../../process/functions/run-subprocess.ts';
import { ExitState } from '../../process/types/exit-state.ts';
import { SubprocessError } from '../../process/types/subprocess-error.ts';
import { ChangeAction } from '../types/change-action.ts';
import { DedupePathsBy } from '../types/dedupe-paths-by.ts';
import type { PackageChanges } from '../types/package-changes.ts';
import {
	WatchPhase,
	type WatchHandle,
} from '../types/watch-handle.ts';
import {
	WatchSession,
	WatchSessionPhase,
} from '../types/watch-session.ts';
import { dedupeSharedPaths } from './dedupe-shared-paths.ts';
import { filterFilesModifiedSince } from './filter-files-modified-since.ts';
import { getChangeLogic } from './get-change-logic.ts';
import { normaliseWatchedFilePath } from './normalise-watched-file-path.ts';
import { processWatchChanges } from './process-watch-changes.ts';

const fileModifiedThresholdMs = 5000;

interface ChangeBatch {
	startedAt: number;
	paths: Map<string, Set<string>>;
}

/** Owns watcher resources, detached change batches, and independent process generations. */
export const watchPackageChanges = (
	packageData: PackageData[],
	packageGraphs: PackageGraphs,
	config: ActivatedWatchConfig,
	rootDir: string,
	logger: Logger,
): WatchHandle => {
	const ready = getDeferredPromise();
	const closed = getDeferredPromise();
	// Public lifecycle promises remain observable without causing unhandled rejections when ignored.
	void ready.promise.catch(noOp);
	void closed.promise.catch(noOp);
	const lifetime = new AbortController();
	const watchers: { close(): void }[] = [];
	const sessions = new Set<WatchSession>();
	const ignoreGlobs = config.ignore ? getIgnoreGlobs(config.ignore) : undefined;
	let phase: WatchPhase = WatchPhase.Initializing;
	let failure: { error: unknown } | undefined;
	let session: WatchSession | undefined;
	let batch: ChangeBatch | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let flushes = Promise.resolve();
	const isCancelled = () => lifetime.signal.aborted;

	const close = (): Promise<void> => {
		if (phase === WatchPhase.Closing || phase === WatchPhase.Closed || phase === WatchPhase.Failed)
			return closed.promise;
		phase = WatchPhase.Closing;
		lifetime.abort();
		ready.reject(failure?.error ?? lifetime.signal.reason);
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
		batch = undefined;
		for (const watcher of watchers) watcher.close();
		for (const current of sessions) current.cancel();
		void (async () => {
			await Promise.allSettled([initialization, flushes]);
			await Promise.all([...sessions].map(current => current.drain()));
			sessions.clear();
			phase = failure ? WatchPhase.Failed : WatchPhase.Closed;
			if (failure) closed.reject(failure.error);
			else closed.resolve();
		})();
		return closed.promise;
	};
	const fail = (error: unknown) => {
		if (phase === WatchPhase.Closing || phase === WatchPhase.Closed || phase === WatchPhase.Failed)
			return;
		failure = { error };
		logger.error(error);
		void close().catch(noOp);
	};
	const dispatch = async (changes: PackageChanges, initial = false) => {
		if (isCancelled()) return;
		const plan = getChangeLogic(
			packageGraphs,
			changes,
			session?.coverage,
			config,
			logger,
		);
		if (!initial && plan.action === ChangeAction.Ignore) return;
		if (session?.phase !== WatchSessionPhase.Active || plan.action === ChangeAction.Restart) {
			if (session) {
				session.cancel();
				await session.drain();
				sessions.delete(session);
			}
			if (isCancelled()) return;
			session = new WatchSession(logger);
			sessions.add(session);
		}
		const current = session;
		if (changes.size) {
			current.coverage
				= current.coverage && plan.action !== ChangeAction.Restart
					? mergeGraphs(current.coverage, plan.changedPackageSubgraph)
					: plan.changedPackageSubgraph;
			logger.info(`${plan.action === ChangeAction.Restart ? 'Restarting processing' : 'Initiating partial processing'} ${config.subprocess.concurrency === 1 ? 'sequentially' : 'in parallel'}.`);
		}
		const processing = current.track(processWatchChanges(
			packageGraphs,
			changes,
			plan.changedPackageProcessOrder,
			current,
			config,
			logger,
		));
		if (initial) {
			await processing;
			if (current.phase === WatchSessionPhase.Failed)
				current.controller.signal.throwIfAborted();
		}
	};
	const schedule = () => {
		if (phase !== WatchPhase.Watching || !batch) return;
		if (timer !== undefined) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = undefined;
			const pending = batch;
			batch = undefined;
			if (!pending) return;
			// Detach before awaiting, then serialize filtering so newer batches cannot overtake older ones.
			flushes = flushes
				.then(async () => {
					if (isCancelled()) return;
					const changes: PackageChanges = new Map();
					for (const [name, paths] of pending.paths) {
						const deduped = dedupeSharedPaths([...paths], DedupePathsBy.Child).sort();
						const processed = await filterFilesModifiedSince(deduped, pending.startedAt - fileModifiedThresholdMs);
						if (isCancelled()) return;
						if (processed.length) changes.set(name, processed);
					}
					if (changes.size) await dispatch(changes);
				})
				.catch(fail);
		}, config.debounceMs);
	};
	const onChange = (
		watchPath: string,
		name: string,
		filePath: string | null,
	) => {
		if (isCancelled()) return;
		// Missing filenames mean the watched directory changed; rescan it rather than dropping the event.
		const path = filePath
			? normalisePath(join(watchPath, normaliseWatchedFilePath(filePath)))
			: normalisePath(watchPath);
		if (ignoreGlobs?.some(glob => glob.match(path))) return;
		batch ??= {
			startedAt: Date.now(),
			paths: new Map(),
		};
		const paths = batch.paths.get(name) ?? new Set<string>();
		paths.add(path);
		batch.paths.set(name, paths);
		schedule();
	};
	const initialization = Promise.resolve()
		.then(async () => {
			if (isCancelled()) return;
			const command = await config.hooks.onInit();
			if (isCancelled()) return;
			if (command) {
				const result = await runSubprocess({
					debugName: 'on init',
					shellCommand: command,
					signal: lifetime.signal,
					cwd: rootDir,
					logger,
				});
				if (isCancelled()) return;
				if (result.state !== ExitState.Completed)
					throw new SubprocessError('Watch initialization failed.', result.exitCode);
			}
			await dispatch(new Map(), true);
			if (isCancelled()) return;
			phase = WatchPhase.Watching;
			ready.resolve();
			schedule();
		})
		.catch(fail);

	try {
		const byPath = new Map(packageData.map(data => [data.path, data]));
		for (const path of dedupeSharedPaths([...byPath.keys()], DedupePathsBy.Parent)) {
			const data = assertDefined(byPath.get(path));
			const watchPath = dirname(path);
			const watcher = watch(
				watchPath,
				{ recursive: true },
				(_event, filename) => {
					onChange(
						watchPath,
						data.name,
						filename,
					);
				},
			);
			watchers.push(watcher);
			watcher.on('error', fail);
		}
	} catch (error) {
		fail(error);
	}

	return {
		get phase() {
			return phase;
		},
		ready: ready.promise,
		closed: closed.promise,
		close,
	};
};
