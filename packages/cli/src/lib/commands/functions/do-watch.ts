import { watchPackages } from '@package-pal/core';
import { noOp } from '@package-pal/util';
import { closeTerminalInput } from '../../terminal-input.ts';
import type { CliContext } from '../common.ts';
import type { Flags } from '../watch.ts';
import { loadWorkspace } from './load-workspace.ts';

export default async function (this: CliContext, flags: Flags) {
	const {
		config,
		rootDir,
		packageData,
		packageGraphs,
		packageOrder,
	} = await loadWorkspace(flags);
	closeTerminalInput();

	const hasWatchHooks = Object.values(config.watch.hooks).some(hook => hook !== noOp);
	if (!hasWatchHooks) {
		throw new Error('No watch hooks defined. The watch command has nothing to do; please configure at least one watch hook.');
	}

	this.output.startStreaming();
	const watcher = watchPackages({
		config,
		packageData,
		packageGraphs,
		packageOrder,
		rootDir,
	});
	const stop = () => {
		void watcher.close().catch(noOp);
	};
	let started = false;
	process.once('SIGINT', stop);
	process.once('SIGTERM', stop);
	void watcher.closed
		.catch((error: unknown) => {
			if (!started) return;
			process.exitCode = 1;
			this.output.process.stderr.write(error instanceof Error ? error.message : String(error));
		})
		.finally(() => {
			process.removeListener('SIGINT', stop);
			process.removeListener('SIGTERM', stop);
			if (started) this.output.close();
		});
	await watcher.ready;
	started = true;
	return { watching: packageData.map(pkg => pkg.name) };
}
