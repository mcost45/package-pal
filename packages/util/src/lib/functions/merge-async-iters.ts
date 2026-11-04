import { assertDefined } from './assert-defined.ts';

const IteratorEvent = {
	Result: 'Result',
	Error: 'Error',
} as const;

type SourceEvent<T>
	= | {
		type: typeof IteratorEvent.Result;
		source: AsyncIterator<T>;
		result: IteratorResult<T>;
	}
	| {
		type: typeof IteratorEvent.Error;
		error: unknown;
	};

/**
 * Keeps one read per source and requests cleanup on early return or failure.
 * Cleanup queued behind a pending read finishes in the background so blocked sources cannot hang callers.
 */
export const mergeAsyncIters = <T>(iterables: AsyncIterable<T>[]): AsyncIterable<T> => ({ async* [Symbol.asyncIterator](): AsyncIterator<T> {
	const sources = new Set<AsyncIterator<T>>();
	const pending = new Set<AsyncIterator<T>>();
	const events: SourceEvent<T>[] = [];
	let wake: (() => void) | undefined;
	let closed = false;
	let failed = false;
	const enqueue = (event: SourceEvent<T>) => {
		if (closed) return;
		events.push(event);
		wake?.();
		wake = undefined;
	};
	const read = (source: AsyncIterator<T>) => {
		pending.add(source);
		void Promise.resolve()
			.then(() => (closed
				? {
						done: true as const,
						value: undefined,
					}
				: source.next()))
			.then((result) => {
				pending.delete(source);
				enqueue({
					type: IteratorEvent.Result,
					source,
					result,
				});
			},
			(error: unknown) => {
				pending.delete(source);
				enqueue({
					type: IteratorEvent.Error,
					error,
				});
			});
	};
	try {
		for (const iterable of iterables) {
			const source = iterable[Symbol.asyncIterator]();
			if (sources.has(source)) continue;
			sources.add(source);
			read(source);
		}
		while (sources.size) {
			if (!events.length)
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			const event = assertDefined(events.shift());
			if (event.type === IteratorEvent.Error) throw event.error;
			if (event.result.done) {
				sources.delete(event.source);
				continue;
			}
			yield event.result.value;
			read(event.source);
		}
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		closed = true;
		const cleanup: Promise<unknown>[] = [];
		for (const source of sources) {
			const closing = Promise.resolve().then(() => source.return?.());
			if (pending.has(source)) void closing.catch(() => undefined);
			else cleanup.push(closing);
		}
		if (failed) await Promise.allSettled(cleanup);
		else await Promise.all(cleanup);
	}
} });
