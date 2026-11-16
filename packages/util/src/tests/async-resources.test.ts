import {
	expect,
	test,
} from 'bun:test';
import {
	getCachedPromise,
	getDeferredPromise,
	KeyedTaskQueue,
	mergeAsyncIters,
} from '@package-pal/util';

test('Per-key queues serialize edits, recover from errors, and allow unrelated keys to progress', async () => {
	const queue = new KeyedTaskQueue<string>();
	const gate = getDeferredPromise();
	const events: string[] = [];
	const first = queue.run('a', async () => {
		await gate.promise;
		events.push('first');
		throw new Error('edit');
	});
	void first.catch(() => undefined);
	const second = queue.run('a', () => {
		events.push('second');
		return Promise.resolve(2);
	});
	await queue.run('b', () => {
		events.push('independent');
		return Promise.resolve();
	});
	expect(events).toEqual(['independent']);
	gate.resolve();
	expect(await first.catch((error: unknown) => error)).toMatchObject({ message: 'edit' });
	expect(await second).toBe(2);
	expect(events).toEqual([
		'independent',
		'first',
		'second',
	]);
});

test('Promise caches deduplicate loads and retry rejected loads', async () => {
	const cache = new Map<string, Promise<number>>();
	const first = getCachedPromise(
		cache,
		'key',
		() => Promise.reject(new Error('read')),
	);
	expect(getCachedPromise(
		cache,
		'key',
		() => Promise.resolve(0),
	)).toBe(first);
	expect(await first.catch((error: unknown) => error)).toMatchObject({ message: 'read' });
	expect(await getCachedPromise(
		cache,
		'key',
		() => Promise.resolve(42),
	)).toBe(42);
});

test('Merged iterators close unfinished sources when the consumer stops', async () => {
	let closed = false;
	async function* source() {
		await Promise.resolve();
		try {
			yield 1;
			yield 2;
		} finally {
			closed = true;
		}
	}
	for await (const value of mergeAsyncIters([source()])) {
		expect(value).toBe(1);
		break;
	}
	expect(closed).toBe(true);
});

test('Merged iterators preserve the original failure and settle cleanup on every source', async () => {
	const failure = new Error('source');
	const closed = new Set<number>();
	const sources: AsyncIterable<number>[] = [0, 1].map(index => ({[Symbol.asyncIterator]() {
		return {
			next: () => Promise.reject(failure),
			return: () => {
				closed.add(index);
				return Promise.reject(new Error('cleanup'));
			},
		};
	}}));
	const collect = async () => {
		for await (const _value of mergeAsyncIters(sources)) {
			/* Consume until failure. */
		}
	};
	expect(await collect().catch((error: unknown) => error)).toBe(failure);
	expect([...closed].sort()).toEqual([0, 1]);
});

test.each([false, true])('Merged iteration settles while another source is blocked (failure=%s)', async (fail) => {
	const started = getDeferredPromise();
	const release = getDeferredPromise();
	const closed = getDeferredPromise();
	const failure = new Error('source failed');
	async function* blocked() {
		try {
			started.resolve();
			await release.promise;
			yield 2;
		} finally {
			closed.resolve();
		}
	}
	async function* source() {
		await started.promise;
		if (fail) throw failure;
		yield 1;
	}
	const consume = async () => {
		for await (const value of mergeAsyncIters([source(), blocked()])) {
			expect(value).toBe(1);
			break;
		}
	};
	const deadline = getDeferredPromise<never>();
	// Failure deadline only: source readiness and cleanup use explicit barriers.
	const timeout = setTimeout(() => {
		deadline.reject(new Error('Merged iteration waited for the blocked source.'));
	}, 1000);
	try {
		const result: unknown = await Promise.race([consume(), deadline.promise]).catch((error: unknown) => error);
		expect(result).toBe(fail ? failure : undefined);
	} finally {
		clearTimeout(timeout);
		release.resolve();
		await closed.promise;
	}
});
