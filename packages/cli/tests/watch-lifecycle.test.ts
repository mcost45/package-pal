import { join } from 'path';
import {
	expect, test,
} from 'bun:test';
import {
	createWorkspace, removeWorkspace, startCli, writePackage,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

test.concurrent.each([
	'onBeforeProcessPackage',
	'onProcessPackage',
	'onBeforePackagesReady',
])(
	'Recovers after a failed %s without reporting readiness', async (failingHook) => {
		const root = createWorkspace();
		await writePackage(root, 'pkg');
		await Bun.write(join(root, 'ppal.config.ts'), `
let fail = true;
const hook = (name, props) => {
  if (!props.totalChanges.size) return;
  if (name === ${JSON.stringify(failingHook)} && fail) { fail = false; return 'exit 1'; }
  const cycle = [...props.totalChanges.values()].flat().some(path => path.endsWith('/first.ts')) ? 'first' : 'second';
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
			await cli.waitFor(/Processing (?:completed|failed|cancelled)[^.]*\./);
			expect(cli.output).toContain('Processing failed.');

			await Bun.write(join(root, 'pkg/second.ts'), 'second change');
			await cli.waitFor(/HOOK:second:onAfterPackagesReady\n/);
			// Readiness is a barrier on stdout. Inspect the complete first-cycle
			// transcript after recovery instead of sampling it immediately after stderr.
			if (failingHook === 'onBeforeProcessPackage') expect(cli.output).not.toContain('HOOK:first:onProcessPackage');
			if (failingHook !== 'onBeforePackagesReady') expect(cli.output).not.toContain('HOOK:first:onAfterProcessPackage');
			expect(cli.output).not.toContain('HOOK:first:onPackagesReady');
			expect(cli.output).not.toContain('HOOK:first:onAfterPackagesReady');
			expect(cli.output).toContain('HOOK:second:onProcessPackage');
			expect(cli.output).toContain('HOOK:second:onAfterProcessPackage');
			expect(cli.output).toContain('HOOK:second:onPackagesReady');
		} finally {
			await cli.stop();
			await removeWorkspace(root);
		}
	}, integrationTestTimeoutMs,
);
