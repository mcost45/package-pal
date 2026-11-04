import { join } from 'path';
import {
	expect, test,
} from 'bun:test';
import {
	bunCommand, startCli, withWorkspace, writePackage,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

test.concurrent.each([
	{ marker: '' },
	{ marker: [''] },
	{ marker: ['', 'UNEXPECTED_ERROR'] },
])(
	'Ignores empty watch error patterns ($marker)',
	({ marker }) => withWorkspace(async (root) => {
		await writePackage(root, 'pkg');
		await Bun.write(join(root, 'ppal.config.ts'),
			`export default {
  adapter: 'package-json', packages: 'pkg', logLevel: 'silent',
  watch: { debounceMs: 20, subprocess: {
    matchLongRunningOutputAsErrored: ${JSON.stringify(marker)},
  }, hooks: {
    onProcessPackage: () => 'echo NORMAL_OUTPUT',
    onProcessPackageError: () => { console.log('UNEXPECTED_RECOVERY'); },
    onPackagesReady: props => console.log(props.totalChanges.size ? 'CHANGE_READY' : 'INITIAL_READY'),
  } },
};`);
		const cli = startCli(root, ['watch']);
		try {
			await cli.waitFor(/INITIAL_READY\n/);
			await Bun.write(join(root, 'pkg/source.ts'), 'changed');
			await cli.waitFor(/CHANGE_READY\n|UNEXPECTED_RECOVERY\n/);
			expect(cli.output).toContain('CHANGE_READY\n');
			expect(cli.output).not.toContain('UNEXPECTED_RECOVERY');
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	{
		asynchronous: false,
		afterReady: false,
		recovered: false,
	},
	{
		asynchronous: true,
		afterReady: false,
		recovered: false,
	},
	{
		asynchronous: true,
		afterReady: true,
		recovered: false,
	},
	{
		asynchronous: true,
		afterReady: true,
		recovered: true,
	},
])(
	'Blocks cycle readiness during error handling (async=$asynchronous, after-ready=$afterReady, recovered=$recovered)',
	({
		asynchronous, afterReady, recovered,
	}) => withWorkspace(async (root) => {
		await writePackage(root, 'pkg');
		const script = join(root, 'worker.ts');
		const gate = join(root, 'allow-error');
		await Bun.write(script,
			afterReady
				? `
import { watch } from 'fs';
const watcher = watch(${JSON.stringify(root)}, (_event, filename) => {
  if (filename !== 'allow-error') return;
  process.stdout.write('WORKER_ERROR\\n');
  watcher.close();
});
process.stdout.write('WORKER_READY\\n');
`
				: 'process.stdout.write("WORKER_READY WORKER_ERROR\\n");');
		const command = bunCommand(script);
		await Bun.write(join(root, 'ppal.config.ts'),
			`const errorStarted = Promise.withResolvers();
export default {
  adapter: 'package-json', packages: 'pkg',
  watch: { debounceMs: 20, subprocess: {
    matchLongRunningOutputAsReady: 'WORKER_READY',
    matchLongRunningOutputAsErrored: 'WORKER_ERROR',
  }, hooks: {
    onProcessPackage: () => ${JSON.stringify(command)},
    onProcessPackageError: ${asynchronous ? `async () => { errorStarted.resolve(); await new Promise(resolve => setImmediate(resolve)); console.log("ERROR_HANDLED"); ${recovered ? 'return "echo RECOVERY_DONE";' : ''} }` : '() => { console.log("ERROR_HANDLED"); }'},
    onAfterProcessPackage: ${afterReady ? `async () => { await Bun.write(${JSON.stringify(gate)}, 'continue'); await errorStarted.promise; }` : '() => {}'},
    onPackagesReady: props => console.log(props.totalChanges.size ? 'CHANGE_READY' : 'INITIAL_READY'),
  } },
};`);
		const cli = startCli(root, ['watch']);
		try {
			await cli.waitFor(/INITIAL_READY\n/);
			await Bun.write(join(root, 'pkg/source.ts'), 'changed');
			await cli.waitFor(/ERROR_HANDLED\n/);
			await cli.waitFor(recovered ? /CHANGE_READY\n/ : /Processing failed\./);
		} finally {
			await cli.stop();
		}
		if (recovered) {
			expect(cli.output).toContain('RECOVERY_DONE');
			expect(cli.output.indexOf('RECOVERY_DONE')).toBeLessThan(cli.output.indexOf('CHANGE_READY'));
			expect(cli.output).not.toContain('Processing failed.');
		} else expect(cli.output).not.toContain('CHANGE_READY');
	}),
	integrationTestTimeoutMs,
);

test.concurrent.each([
	'onBeforeProcessPackage',
	'onProcessPackage',
	'onBeforePackagesReady',
])(
	'Recovers after a failed %s without reporting readiness',
	failingHook => withWorkspace(async (root) => {
		await writePackage(root, 'pkg');
		await Bun.write(join(root, 'ppal.config.ts'),
			`
const hook = (name, props) => {
  if (!props.totalChanges.size) return;
  const cycle = [...props.totalChanges.values()].flat().some(path => path.endsWith('/second.ts')) ? 'second' : 'first';
  // Repeated file notifications must keep failing until the recovery change.
  if (name === ${JSON.stringify(failingHook)} && cycle === 'first') return 'exit 1';
  console.log('HOOK:' + cycle + ':' + name);
};
export default {
  adapter: 'package-json', packages: 'pkg',
  watch: { debounceMs: 20, hooks: {
    onBeforeProcessPackage: props => hook('onBeforeProcessPackage', props),
    onProcessPackage: props => hook('onProcessPackage', props),
    onAfterProcessPackage: props => hook('onAfterProcessPackage', props),
    onBeforePackagesReady: props => hook('onBeforePackagesReady', props),
    onPackagesReady: props => props.totalChanges.size ? hook('onPackagesReady', props) : console.log('INITIAL_READY'),
    onAfterPackagesReady: props => hook('onAfterPackagesReady', props),
  } },
};`);
		const cli = startCli(root, ['watch']);
		try {
			await cli.waitFor(/INITIAL_READY/);
			await Bun.write(join(root, 'pkg/first.ts'), 'first change');
			await cli.waitFor(/Processing failed\./);
			expect(cli.output).toContain('Processing failed.');

			await Bun.write(join(root, 'pkg/second.ts'), 'second change');
			await cli.waitFor(/HOOK:second:onAfterPackagesReady\n/);
			// Readiness is a barrier on stdout. Inspect the complete first-cycle
			// transcript after recovery instead of sampling it immediately after stderr.
			if (failingHook === 'onBeforeProcessPackage')
				expect(cli.output).not.toContain('HOOK:first:onProcessPackage');
			if (failingHook !== 'onBeforePackagesReady')
				expect(cli.output).not.toContain('HOOK:first:onAfterProcessPackage');
			expect(cli.output).not.toContain('HOOK:first:onPackagesReady');
			expect(cli.output).not.toContain('HOOK:first:onAfterPackagesReady');
			expect(cli.output).toContain('HOOK:second:onProcessPackage');
			expect(cli.output).toContain('HOOK:second:onAfterProcessPackage');
			expect(cli.output).toContain('HOOK:second:onPackagesReady');
		} finally {
			await cli.stop();
		}
	}),
	integrationTestTimeoutMs,
);
