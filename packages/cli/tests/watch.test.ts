import {
	mkdir,
	rename,
} from 'fs/promises';
import { join } from 'path';
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	test,
} from 'bun:test';
import {
	bunCommand,
	createWorkspace,
	removeWorkspace,
	runCli,
	startCli,
	withWorkspace,
	writePackage,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

describe('Watch configuration and package processing', () => {
	const withFixture = (run: (root: string) => Promise<void>) => withWorkspace(async (root) => {
		await writePackage(root, 'pkg');
		await run(root);
	});

	test.concurrent(
		'Rejects watch configuration without hooks with an actionable CLI error',
		() => withFixture(async (root) => {
			await Bun.write(join(root, 'ppal.config.ts'), 'export default '
			+ JSON.stringify({
				adapter: 'package-json',
				packages: 'pkg',
			}));
			const result = await runCli(root, ['watch']);
			expect(result.code).not.toBe(0);
			expect(result.stderr).toContain('No watch hooks defined. The watch command has nothing to do; please configure at least one watch hook.');
		}),
		integrationTestTimeoutMs,
	);

	test.concurrent(
		'Runs the configured initialization hook',
		() => withFixture(async (root) => {
			await Bun.write(join(root, 'ppal.config.ts'), `export default {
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
		}),
		integrationTestTimeoutMs,
	);

	test.concurrent.each([false, true])(
		'Preserves workspace ordering in a filtered watch when partialProcessing=%s',
		partialProcessing => withFixture(async (root) => {
			await writePackage(
				root,
				'Zed',
				'1.0.0',
				{ Lib: '*' },
			);
			await writePackage(
				root,
				'Middle',
				'1.0.0',
				{ Base: '*' },
			);
			await writePackage(root, 'Base');
			await writePackage(root, 'Lib');
			await writePackage(
				root,
				'App',
				'1.0.0',
				{
					Lib: '*',
					Middle: '*',
				},
			);
			await Bun.write(join(root, 'ppal.config.ts'), `
const processed = [];
export default {
  adapter: 'package-json', packages: '*',
  watch: { debounceMs: 20, subprocess: { concurrency: 1, partialProcessing: ${String(partialProcessing)} }, hooks: {
    onProcessPackage: props => { if (props.totalChanges.size) processed.push(props.name); },
    onPackagesReady: props => {
      if (!props.totalChanges.size) return console.log('INITIAL_READY');
      console.log('PROCESSED:' + JSON.stringify(processed));
      console.log('ORDER:' + JSON.stringify(props.totalProcessOrder));
    },
  } },
};`);
			const listed = await runCli(root, [
				'list',
				'Lib',
				'--json',
			]);
			expect(listed.code).toBe(0);
			const { data } = JSON.parse(listed.stdout) as { data: { packages: { name: string }[] } };
			expect(data.packages.map(pkg => pkg.name)).toEqual([
				'Lib',
				'Zed',
				'App',
			]);
			const cli = startCli(root, ['watch']);
			try {
				await cli.waitFor(/INITIAL_READY\n/);
				await Bun.write(join(root, 'Lib/source.ts'), 'changed');
				await cli.waitFor(/ORDER:.*\n/);
				expect(cli.output).toContain('PROCESSED:["Lib","Zed","App"]');
				expect(cli.output).toContain('ORDER:[["Lib"],["Zed"],["App"]]');
			} finally {
				await cli.stop();
			}
		}),
		integrationTestTimeoutMs,
	);

	test.concurrent('Keeps a ready worker alive and reruns a completed dependent on later edits', () => withWorkspace(async (root) => {
		await writePackage(root, 'Lib');
		await writePackage(
			root,
			'App',
			'1.0.0',
			{ Lib: '*' },
		);
		const worker = join(root, 'worker.ts');
		await Bun.write(worker, 'console.log("WORKER_STARTED", process.pid); setInterval(() => {}, 60000);');
		await Bun.write(join(root, 'ppal.config.ts'), `export default {
			packages: '*', logLevel: 'silent',
			watch: { debounceMs: 20, subprocess: { partialProcessing: true, matchLongRunningOutputAsReady: 'WORKER_STARTED' }, hooks: {
				onProcessPackage: ({name, totalChanges}) => {
					if (name === 'Lib') return ${JSON.stringify(bunCommand(worker))};
					console.log('BUILT', [...totalChanges.values()].flat().join(','));
				},
				onPackagesReady: ({totalChanges}) => console.log('READY', [...totalChanges.values()].flat().join(',')),
			} },
		};`);
		const cli = startCli(root, ['watch']);
		try {
			await cli.waitFor(/READY *\r?\n/);
			const edit = async (file: string) => {
				const staged = join(root, file);
				await Bun.write(staged, file);
				await rename(staged, join(
					root,
					'Lib',
					file,
				));
				await cli.waitFor(new RegExp('READY [^\\n]*' + RegExp.escape(file) + '\\r?\\n'));
			};
			await edit('first.ts');
			const workers = cli.output.match(/WORKER_STARTED \d+/g);
			expect(workers).toHaveLength(1);
			await edit('second.ts');
			expect(cli.output).toMatch(/BUILT [^\n]*second\.ts/);
			expect(cli.output.match(/WORKER_STARTED \d+/g)).toEqual(workers);
		} finally {
			await cli.stop();
		}
	}), integrationTestTimeoutMs);

	test.concurrent.each([1, undefined])(
		'Waits for dependencies below a cycle before processing dependents with concurrency=%s',
		concurrency => withFixture(async (root) => {
			await writePackage(
				root,
				'CycleA',
				'1.0.0',
				{ CycleB: '*' },
			);
			await writePackage(
				root,
				'CycleB',
				'1.0.0',
				{ CycleA: '*' },
			);
			await writePackage(
				root,
				'Lib',
				'1.0.0',
				{ CycleA: '*' },
			);
			await writePackage(
				root,
				'App',
				'1.0.0',
				{ Lib: '*' },
			);
			await Bun.write(join(root, 'ppal.config.ts'), `
let libReady = false;
let appHadDependency = false;
export default {
  adapter: 'package-json', packages: '*', logLevel: 'silent',
  watch: { debounceMs: 20, subprocess: { concurrency: ${String(concurrency)} }, hooks: {
    onProcessPackage: async props => {
      if (props.name === 'Lib') { await Promise.resolve(); libReady = true; }
      if (props.name === 'App') appHadDependency = libReady;
    },
    onPackagesReady: props => console.log(props.totalChanges.size
      ? 'APP_DEPENDENCY_READY:' + appHadDependency : 'INITIAL_READY'),
  } },
};`);
			const cli = startCli(root, ['watch']);
			try {
				await cli.waitFor(/INITIAL_READY\n/);
				await Bun.write(join(root, 'Lib/source.ts'), 'changed');
				await cli.waitFor(/APP_DEPENDENCY_READY:(?:true|false)\n/);
				expect(cli.output).toContain('APP_DEPENDENCY_READY:true');
			} finally {
				await cli.stop();
			}
		}),
		integrationTestTimeoutMs,
	);

	test.concurrent.each([false, true])(
		'Processes every affected circular package when partialProcessing=%s',
		partialProcessing => withFixture(async (root) => {
			await writePackage(
				root,
				'A',
				'1.0.0',
				{ B: '^1.0.0' },
			);
			await writePackage(
				root,
				'B',
				'1.0.0',
				{ A: '^1.0.0' },
			);
			await writePackage(root, 'unrelated');
			await Bun.write(join(root, 'ppal.config.ts'), `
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
		}),
		integrationTestTimeoutMs,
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
			, ,
			directory,
		]) => {
			await mkdir(join(
				workspace,
				'pkg',
				directory,
			), { recursive: true });
		}));
		await Bun.write(join(workspace, 'ppal.config.ts'), `export default {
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
			changed,
			expected,
			directory,
		) => {
			if (!root || !cli) throw new Error('Expected the watcher fixture to be initialized');
			const expectedPath = join(
				root,
				'pkg',
				directory,
				expected,
			).replaceAll('\\', '/');
			await Bun.write(join(
				root,
				'pkg',
				directory,
				changed,
			), 'changed');
			// Each case has a unique path. Wait for that cycle's readiness before
			// inspecting its output or allowing the next case to write another file.
			await cli.waitFor(new RegExp(RegExp.escape('READY_FOR:' + expectedPath) + '\n'));
			expect(cli.output).toContain('CHANGED:' + expectedPath + '\n');
		},
		integrationTestTimeoutMs,
	);
});
