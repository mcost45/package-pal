import { mkdir } from 'fs/promises';
import { join } from 'path';
import {
	afterAll, afterEach, beforeAll, beforeEach, describe, expect, test,
} from 'bun:test';
import {
	createWorkspace, removeWorkspace, runCli, startCli, writePackage,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

describe('Watch configuration and package processing', () => {
	let root: string;
	beforeEach(async () => {
		root = createWorkspace();
		await writePackage(root, 'pkg');
	});
	afterEach(() => removeWorkspace(root));

	test(
		'Rejects watch configuration without hooks with an actionable CLI error', async () => {
			await Bun.write(join(root, 'ppal.config.ts'),
				'export default '
				+ JSON.stringify({
					adapter: 'package-json',
					packages: 'pkg',
				}));
			const result = await runCli(root, ['watch']);
			expect(result.code).not.toBe(0);
			expect(result.stderr).toContain('No watch hooks defined. The watch command has nothing to do; please configure at least one watch hook.');
		}, integrationTestTimeoutMs,
	);

	test(
		'Runs the configured initialization hook', async () => {
			await Bun.write(join(root, 'ppal.config.ts'),
				`export default {
	  adapter: 'package-json', packages: 'pkg',
	  watch: { hooks: {
	    onInit: () => 'echo WATCH_INITIALIZED',
	    onPackagesReady: () => console.log('WATCH_READY'),
	  } },
	};`);
			const cli = startCli(root, ['watch']);
			try {
				await cli.waitFor(/WATCH_INITIALIZED/);
				// The ready hook runs after the initialization command has exited and
				// its output has drained. Its first output chunk alone is not that barrier.
				await cli.waitFor(/WATCH_READY\n/);
			} finally {
				await cli.stop();
			}
		}, integrationTestTimeoutMs,
	);

	test.each([false, true])(
		'Processes every affected circular package when partialProcessing=%s',
		async (partialProcessing) => {
			await writePackage(
				root, 'A', '1.0.0', { B: '^1.0.0' },
			);
			await writePackage(
				root, 'B', '1.0.0', { A: '^1.0.0' },
			);
			await writePackage(root, 'unrelated');
			await Bun.write(join(root, 'ppal.config.ts'),
				`
	const processed = new Set();
	export default {
	  adapter: 'package-json', packages: '*',
	  watch: { debounceMs: 20, subprocess: { partialProcessing: ${String(partialProcessing)} }, hooks: {
	    onProcessPackage: props => { if (props.totalChanges.size) processed.add(props.name); },
	    onPackagesReady: props => console.log(props.totalChanges.size
	      ? 'PROCESSED:' + JSON.stringify([...processed].sort()) : 'INITIAL_READY'),
	  } },
	};`);
			const cli = startCli(root, ['watch']);
			try {
				await cli.waitFor(/INITIAL_READY/);
				await Bun.write(join(root, 'A/source.ts'), 'changed');
				await cli.waitFor(/PROCESSED:.*\n/);
				expect(cli.output).toContain('PROCESSED:["A","B"]');
			} finally {
				await cli.stop();
			}
		}, integrationTestTimeoutMs,
	);
});

describe('Watched file paths', () => {
	let root: string | undefined;
	let cli: ReturnType<typeof startCli> | undefined;
	const cases = ([
		['file.ts.tmp', 'file.ts'],
		['file.ts.temp', 'file.ts'],
		['file.ts.bak', 'file.ts'],
		['file.ts.backup', 'file.ts'],
		['file.ts~', 'file.ts'],
		['.index.ts.swp', 'index.ts'],
		['.index.ts.swo', 'index.ts'],
		['.index.ts.swn', 'index.ts'],
		['..env.swp', '.env'],
		['index.ts', 'index.ts'],
		['nested/index.ts', 'nested/index.ts'],
	] as const).map(([changed, expected], index) => [
		changed,
		expected,
		'case-' + index.toString(),
	] as const);

	beforeAll(async () => {
		const workspace = createWorkspace();
		root = workspace;
		await writePackage(workspace, 'pkg');
		// Create case directories before watching so setup cannot generate events.
		await Promise.all(cases.map(async ([
			, , directory,
		]) => {
			await mkdir(join(
				workspace, 'pkg', directory,
			), { recursive: true });
		}));
		await Bun.write(join(workspace, 'ppal.config.ts'),
			`export default {
  adapter: 'package-json', packages: 'pkg',
  watch: { debounceMs: 20, hooks: {
    onProcessPackage: props => { for (const path of props.filePaths) console.log('CHANGED:' + path); },
    onPackagesReady: props => {
      if (!props.totalChanges.size) console.log('INITIAL_READY');
      for (const paths of props.totalChanges.values()) for (const path of paths) console.log('READY_FOR:' + path);
    },
  } },
};`);
		cli = startCli(workspace, ['watch']);
		await cli.waitFor(/INITIAL_READY\n/);
	});
	afterAll(async () => {
		try {
			await cli?.stop();
		} finally {
			if (root) await removeWorkspace(root);
		}
	});

	test.each(cases)(
		'Reports changes to %s as %s through watch hooks',
		async (
			changed, expected, directory,
		) => {
			if (!root || !cli) throw new Error('Expected the watcher fixture to be initialized');
			const expectedPath = join(
				root, 'pkg', directory, expected,
			).replaceAll('\\', '/');
			await Bun.write(join(
				root, 'pkg', directory, changed,
			), 'changed');
			// Each case has a unique path. Wait for that cycle's readiness before
			// inspecting its output or allowing the next case to write another file.
			await cli.waitFor(new RegExp(RegExp.escape('READY_FOR:' + expectedPath) + '\n'));
			expect(cli.output).toContain('CHANGED:' + expectedPath + '\n');
		}, integrationTestTimeoutMs,
	);
});
