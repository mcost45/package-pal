import {
	getDeferredPromise,
	getStringMatcher,
	noOp,
} from '@package-pal/util';
import type { ValueOf } from '@package-pal/util';
import type { ActivatedWatchConfig } from '../../configuration/types/activated-config.ts';
import { runSubprocess } from '../../process/functions/run-subprocess.ts';
import { ExitState } from '../../process/types/exit-state.ts';
import type { StdType } from '../../process/types/std-type.ts';
import type { WatchSession } from '../types/watch-session.ts';

const WorkerPhase = {
	Starting: 'Starting',
	Ready: 'Ready',
	Recovering: 'Recovering',
	Completed: 'Completed',
	Failed: 'Failed',
	Cancelled: 'Cancelled',
} as const;

const nonEmptyPatterns = (text: string | string[] | null): string[] => (
	Array.isArray(text) ? text : text ? [text] : []
).filter(value => value !== '');

/** Readiness is a barrier; the session retains ownership of the process after it becomes ready. */
export const runWatchProcess = async (
	packageName: string,
	options: Parameters<typeof runSubprocess>[0],
	session: WatchSession,
	readyText: string | string[] | null,
	errorText: string | string[] | null,
	onError: () => ReturnType<ActivatedWatchConfig['hooks']['onProcessPackageError']>,
) => {
	const barrier = getDeferredPromise();
	const state: {
		phase: ValueOf<typeof WorkerPhase>;
		exit?: Awaited<ReturnType<typeof runSubprocess>>;
	} = { phase: WorkerPhase.Starting };
	const readyPatterns = nonEmptyPatterns(readyText);
	const errorPatterns = nonEmptyPatterns(errorText);
	const matchers = new Map<
		StdType,
		{
			ready: ReturnType<typeof getStringMatcher>;
			error: ReturnType<typeof getStringMatcher>;
		}
	>();
	const signal = session.controller.signal;
	const isCancelled = () => signal.aborted;
	const fail = (error?: unknown) => {
		state.phase = WorkerPhase.Failed;
		session.fail(error);
		barrier.resolve();
	};
	const cancel = () => {
		state.phase = WorkerPhase.Cancelled;
		barrier.resolve();
	};
	const settle = () => {
		if (isCancelled()) {
			cancel();
			return;
		}
		if (state.exit?.state === ExitState.Errored) {
			fail();
			return;
		}
		if (state.exit?.state === ExitState.Cancelled) {
			cancel();
			return;
		}
		if (state.phase === WorkerPhase.Recovering || state.phase === WorkerPhase.Failed) return;
		if (state.exit) state.phase = WorkerPhase.Completed;
		else if ([...matchers.values()].some(matcher => matcher.ready.matched() !== undefined)) {
			state.phase = WorkerPhase.Ready;
			session.liveWorkers.add(packageName);
		}
		if (state.phase === WorkerPhase.Ready || state.phase === WorkerPhase.Completed) barrier.resolve();
	};
	signal.addEventListener(
		'abort',
		cancel,
		{ once: true },
	);
	if (isCancelled()) cancel();
	const completion = runSubprocess({
		...options,
		signal,
		onStdChunk: (chunk, type) => {
			if (isCancelled() || state.phase === WorkerPhase.Failed) return;
			let matcher = matchers.get(type);
			if (!matcher) {
				matcher = {
					ready: getStringMatcher(readyPatterns),
					error: getStringMatcher(errorPatterns),
				};
				matchers.set(type, matcher);
			}
			matcher.ready.push(chunk);
			const error = matcher.error.push(chunk).matched();
			// Errors take precedence when one chunk contains both markers.
			if (error !== undefined && state.phase !== WorkerPhase.Recovering) {
				state.phase = WorkerPhase.Recovering;
				options.logger?.error(`'${options.debugName}' subprocess matched error text '${error}'.`);
				const recovery = Promise.resolve()
					.then(onError)
					.then(async (command) => {
						if (isCancelled()) return;
						if (!command) {
							fail();
							return;
						}
						const result = await runSubprocess({
							...options,
							debugName: `recover ${options.debugName}`,
							shellCommand: command,
							signal,
						});
						if (isCancelled()) return;
						if (result.state !== ExitState.Completed) {
							fail();
							return;
						}
						for (const entry of matchers.values()) entry.error.reset();
						state.phase = WorkerPhase.Starting;
						settle();
					})
					.catch(fail);
				void session.trackRecovery(recovery);
			}
			settle();
		},
	}).then((result) => {
		session.liveWorkers.delete(packageName);
		state.exit = result;
		settle();
	}, fail);
	void session.track(Promise.all([completion, barrier.promise]).then(() => {
		signal.removeEventListener('abort', cancel);
	}));
	await barrier.promise;
	// The barrier may be cancelled while a user recovery hook is still pending.
	if (isCancelled()) return;
	void completion.catch(noOp);
};
