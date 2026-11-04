import type { ValueOf } from '../types/value-of.ts';
import { assertDefined } from './assert-defined.ts';
import { isDefined } from './is-defined.ts';

const RunPhase = {
	Running: 'Running',
	Failed: 'Failed',
} as const;

/** Stops claiming tasks on failure or cancellation and drains all started work before settling. */
export const runAsync = async <T>(
	tasks: (() => Promise<T>)[],
	concurrency?: number | null,
	signal?: {
		readonly aborted: boolean;
		throwIfAborted(): void;
	},
) => {
	if (isDefined(concurrency) && (!Number.isSafeInteger(concurrency) || concurrency <= 0)) {
		throw new Error('Concurrency must be a positive integer.');
	}
	const results = new Array<T>(tasks.length);
	const state: {
		phase: ValueOf<typeof RunPhase>;
		error?: unknown;
	} = { phase: RunPhase.Running };
	let index = 0;
	const hasFailed = () => state.phase === RunPhase.Failed;

	const concurrentTasks = async () => {
		while (!hasFailed() && !signal?.aborted && index < tasks.length) {
			const taskIndex = index++;
			try {
				results[taskIndex] = await assertDefined(tasks[taskIndex])();
			} catch (error) {
				if (!hasFailed()) {
					state.phase = RunPhase.Failed;
					state.error = error;
				}
			}
		}
	};

	await Promise.all(Array.from({ length: Math.min(concurrency ?? tasks.length, tasks.length) }, concurrentTasks));
	if (state.phase === RunPhase.Failed) throw state.error;
	signal?.throwIfAborted();

	return results;
};
