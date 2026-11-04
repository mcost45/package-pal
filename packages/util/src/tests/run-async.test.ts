import {
	expect, test,
} from 'bun:test';
import {
	runAsync, getDeferredPromise,
} from '@package-pal/util';

test.each([
	NaN,
	0.5,
	Infinity,
	0,
	-1,
])('Rejects invalid concurrency %s before running work',
	async (concurrency) => {
		let executed = false;
		const result = await runAsync([() => {
			executed = true;
			return Promise.resolve('done');
		}],
		concurrency).catch((error: unknown) => error);
		expect(result).toMatchObject({ message: 'Concurrency must be a positive integer.' });
		expect(executed).toBe(false);
	});

test('Stops queued work on failure and drains started tasks before rejecting', async () => {
	const gate = getDeferredPromise();
	const started = getDeferredPromise();
	const failure = new Error('task failed');
	const events: string[] = [];
	const result = runAsync([
		() => Promise.reject(failure),
		async () => {
			started.resolve();
			await gate.promise;
			events.push('drained');
		},
		() => {
			events.push('queued');
			return Promise.resolve();
		},
	],
	2);
	let settled = false;
	void result.then(() => {
		settled = true;
	},
	() => {
		settled = true;
	});
	await started.promise;
	expect(settled).toBe(false);
	gate.resolve();
	expect(await result.catch((error: unknown) => error)).toBe(failure);
	expect(events).toEqual(['drained']);
});

test('Returns results in task order, including empty inputs', async () => {
	expect(await runAsync([])).toEqual([]);
	const gate = getDeferredPromise();
	const result = runAsync([async () => {
		await gate.promise;
		return 1;
	}, () => Promise.resolve(2)],
	2);
	gate.resolve();
	expect(await result).toEqual([1, 2]);
});

test('Does not start queued tasks after a synchronous failure', async () => {
	let queued = false;
	const failed: unknown = await runAsync([() => {
		throw new Error('sync');
	}, () => {
		queued = true;
		return Promise.resolve();
	}]).catch((error: unknown) => error);
	expect(failed).toMatchObject({ message: 'sync' });
	expect(queued).toBe(false);
});

test('Cancellation stops queued tasks and preserves the abort reason', async () => {
	const controller = new AbortController();
	const reason = new Error('cancelled');
	let queued = false;
	const cancelled: unknown = await runAsync(
		[() => {
			controller.abort(reason);
			return Promise.resolve();
		}, () => {
			queued = true;
			return Promise.resolve();
		}],
		1,
		controller.signal,
	).catch((error: unknown) => error);
	expect(cancelled).toBe(reason);
	expect(queued).toBe(false);
});
