import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import {
	join,
	resolve,
	sep,
} from 'path';
import {
	assertDefined,
	getDeferredPromise,
	noOp,
	normalisePath,
} from '@package-pal/util';
import type { DeferredPromise } from '@package-pal/util';
import {
	afterAll,
	expect,
	mock,
	test,
} from 'bun:test';

// Substitute only OS event delivery and stat timing. The public API, graph logic,
// filtering, files, watcher resources, hooks, and lifecycle all remain real.
const nativeFs = { ...fs };
const nativePromises = { ...fsPromises };
const controlledDirectories = new Set<string>();
const subscriptions = new Map<
	string,
	{
		watcher: fs.FSWatcher;
		notify(filename: string): void;
		closed: Promise<void>;
	}
>();
const delayedStats = new Map<string, {
	entered: DeferredPromise<void>;
	release: DeferredPromise<void>;
}>();
const key = (path: string) => normalisePath(resolve(path));
await mock.module('fs', () => ({
	...nativeFs,
	watch: new Proxy(nativeFs.watch, {apply(
		target,
		receiver,
		args: unknown[],
	): fs.FSWatcher {
		const directory = key(String(args[0]));
		if (!controlledDirectories.has(directory))
			return Reflect.apply(
				target,
				receiver,
				args,
			) as fs.FSWatcher;
		const listener = args.at(-1) as fs.WatchListener<string>;
		const watcher = nativeFs.watch(String(args[0]), { recursive: true });
		const closed = getDeferredPromise();
		watcher.once('close', () => {
			closed.resolve();
		});
		subscriptions.set(directory, {
			watcher,
			notify: (filename) => {
				listener('change', filename);
			},
			closed: closed.promise,
		});
		return watcher;
	}}),
}));
await mock.module('fs/promises', () => ({
	...nativePromises,
	stat: new Proxy(nativePromises.stat, {apply(
		target,
		receiver,
		args: unknown[],
	) {
		const read = () => Reflect.apply(
			target,
			receiver,
			args,
		) as ReturnType<typeof nativePromises.stat>;
		const delay = delayedStats.get(key(String(args[0])));
		if (!delay) return read();
		delay.entered.resolve();
		return delay.release.promise.then(read);
	}}),
}));
const {
	getPackageGraphs,
	readPackagePalConfig,
	watchPackages,
	WatchPhase,
}
	= await import('@package-pal/core');
type WatchConfig = Awaited<ReturnType<typeof readPackagePalConfig>>['config']['watch'];
interface WatchFixture {
	handle: ReturnType<typeof watchPackages>;
	root: string;
	directory: string;
	errors: unknown[];
	subscription: NonNullable<ReturnType<typeof subscriptions.get>>;
}

const withWatchWorkspace = async (run: (root: string) => Promise<void>) => {
	const root = nativeFs.mkdtempSync(join(import.meta.dirname, 'temp-watch-'));
	if (!resolve(root).startsWith(resolve(import.meta.dirname) + sep))
		throw new Error('Unexpected fixture path');
	try {
		await Bun.write(join(root, 'pkg/package.json'), '{"name":"pkg"}');
		await Bun.write(join(root, 'ppal.config.ts'), 'export default { logLevel: "silent" };');
		await run(root);
	} finally {
		nativeFs.rmSync(root, {
			recursive: true,
			force: true,
		});
	}
};

const withWatch = async (hooks: Partial<WatchConfig['hooks']>, run: (fixture: WatchFixture) => Promise<void>) => withWatchWorkspace(async (root) => {
	const directory = join(root, 'pkg');
	const configPath = join(root, 'ppal.config.ts');
	const { config: defaults } = await readPackagePalConfig({ overrideConfigPath: configPath });
	const errors: unknown[] = [];
	const config = {
		...defaults,
		watch: {
			...defaults.watch,
			debounceMs: 0,
			hooks: {
				...defaults.watch.hooks,
				...hooks,
			},
		},
		logger: {
			debug: noOp,
			info: noOp,
			warn: noOp,
			error: (error: unknown) => {
				errors.push(error);
			},
		},
	};
	const data = [{
		name: 'pkg',
		dir: 'pkg',
		path: join(directory, 'package.json'),
		rawContent: '{"name":"pkg"}',
	}];
	controlledDirectories.add(key(directory));
	const handle = watchPackages({
		config,
		rootDir: root,
		packageData: data,
		packageGraphs: getPackageGraphs({
			config,
			packageData: data,
		}),
	});
	const subscription = assertDefined(subscriptions.get(key(directory)));
	try {
		await run({
			handle,
			root,
			directory,
			errors,
			subscription,
		});
	} finally {
		for (const [path, delay] of delayedStats)
			if (path.startsWith(key(root) + '/')) {
				delay.release.resolve();
				delayedStats.delete(path);
			}
		await handle.close().catch(noOp);
		await subscription.closed;
		controlledDirectories.delete(key(directory));
		subscriptions.delete(key(directory));
	}
});
afterAll(async () => {
	await mock.module('fs', () => nativeFs);
	await mock.module('fs/promises', () => nativePromises);
});

test.concurrent('Retains file changes delivered while the preceding batch is being filtered', async () => {
	const secondReady = getDeferredPromise();
	const seen: string[] = [];
	await withWatch({onPackagesReady: (props) => {
		const paths = [...props.totalChanges.values()].flat();
		seen.push(...paths);
		if (paths.some(path => path.endsWith('/second.ts'))) secondReady.resolve();
	}}, async ({
		handle,
		directory,
		subscription,
	}) => {
		await handle.ready;
		const entered = getDeferredPromise();
		const release = getDeferredPromise();
		delayedStats.set(key(join(directory, 'first.ts')), {
			entered,
			release,
		});
		await Bun.write(join(directory, 'first.ts'), 'first');
		subscription.notify('first.ts');
		await entered.promise;
		await Bun.write(join(directory, 'second.ts'), 'second');
		subscription.notify('second.ts');
		release.resolve();
		await secondReady.promise;
		expect(seen.some(path => path.endsWith('/first.ts'))).toBe(true);
		expect(seen.some(path => path.endsWith('/second.ts'))).toBe(true);
	});
});

test.concurrent('Closing during initialization prevents late commands and readiness', async () => {
	const entered = getDeferredPromise();
	const initialization = getDeferredPromise<string>();
	let becameReady = false;
	await withWatch({
		onInit: () => {
			entered.resolve();
			return initialization.promise;
		},
		onPackagesReady: () => {
			becameReady = true;
		},
	}, async ({
		handle,
		errors,
		subscription,
	}) => {
		await entered.promise;
		const closed = handle.close();
		initialization.resolve('exit 9');
		await closed;
		await handle.close();
		await subscription.closed;
		expect(handle.phase).toBe(WatchPhase.Closed);
		expect(errors).toEqual([]);
		expect(becameReady).toBe(false);
	});
});

test.concurrent('Closing during filtering prevents package processing', async () => {
	let processed = false;
	await withWatch({onProcessPackage: () => {
		processed = true;
	}}, async ({
		handle,
		directory,
		subscription,
	}) => {
		await handle.ready;
		const entered = getDeferredPromise();
		const release = getDeferredPromise();
		delayedStats.set(key(join(directory, 'source.ts')), {
			entered,
			release,
		});
		await Bun.write(join(directory, 'source.ts'), 'source');
		subscription.notify('source.ts');
		await entered.promise;
		const closed = handle.close();
		release.resolve();
		await closed;
		expect(processed).toBe(false);
	});
});

test.concurrent.each(['onInit', 'onBeforePackagesReady'] as const)('A thrown %s hook fails watch initialization without declaring readiness', async (hook) => {
	const failure = new Error('initialization failed');
	let becameReady = false;
	await withWatch({
		[hook]: () => {
			throw failure;
		},
		onPackagesReady: () => {
			becameReady = true;
		},
	}, async ({ handle }) => {
		const readiness: unknown = await handle.ready.catch((error: unknown) => error);
		expect(readiness).toBe(failure);
		const closure: unknown = await handle.closed.catch((error: unknown) => error);
		expect(closure).toBe(readiness);
		expect(handle.phase).toBe(WatchPhase.Failed);
		expect(becameReady).toBe(false);
	});
});

const commandTimeoutMs = 10000;
test.concurrent.each([
	{
		hook: 'onInit',
		message: 'Watch initialization failed.',
	},
	{
		hook: 'onBeforePackagesReady',
		message: 'Watch hook \'before packages ready\' failed.',
	},
])('A failed $hook command fails watch initialization without declaring readiness', ({
	hook,
	message,
}) => withWatchWorkspace(async (root) => {
	const windows = process.platform === 'win32';
	const child = Bun.spawn([
		process.execPath,
		...(windows ? ['--no-orphans'] : []),
		join(import.meta.dirname, 'watch-initialization-fixture.ts'),
		hook,
	], {
		cwd: root,
		// Keep shell selection and user profiles out of the test runner's environment.
		env: {
			...process.env,
			BASH_VERSION: undefined,
			ZSH_VERSION: undefined,
			FISH_VERSION: undefined,
			MSYSTEM: undefined,
			MINGW_PREFIX: undefined,
			...(windows ? { PATH: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32') } : { SHELL: '/bin/sh' }),
		},
		stdout: 'pipe',
		stderr: 'pipe',
		windowsHide: true,
		timeout: commandTimeoutMs,
	});
	const [
		code,
		stdout,
		stderr,
	] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(code, stderr || stdout).toBe(0);
	expect(JSON.parse(stdout)).toEqual({
		message,
		exitCode: 7,
		phase: WatchPhase.Failed,
		sameFailure: true,
		becameReady: false,
	});
}), commandTimeoutMs + 5000);

test.concurrent('Filesystem watcher errors close the lifecycle and remain observable', () => withWatch({}, async ({
	handle,
	subscription,
}) => {
	await handle.ready;
	const failure = new Error('watch failed');
	subscription.watcher.emit('error', failure);
	const closure: unknown = await handle.closed.catch((error: unknown) => error);
	expect(closure).toBe(failure);
	expect(handle.phase).toBe(WatchPhase.Failed);
}));
