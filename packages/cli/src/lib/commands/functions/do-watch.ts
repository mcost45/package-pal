import { watchPackages } from '@package-pal/core';
import { noOp } from '@package-pal/util';
import type { CliContext } from '../common.ts';
import type { Flags } from '../watch.ts';
import { loadWorkspace } from './load-workspace.ts';

export default async function (this: CliContext, flags: Flags) {
	const {
		config, rootDir, packageData, packageGraphs,
	} = await loadWorkspace(flags);

	const hasWatchHooks = Object.values(config.watch.hooks).some(hook => hook !== noOp);
	if (!hasWatchHooks) {
		throw new Error('No watch hooks defined. The watch command has nothing to do; please configure at least one watch hook.');
	}

	this.output.streaming = !!flags.json;
	watchPackages({
		config,
		packageData,
		packageGraphs,
		rootDir,
	});
	return { watching: packageData.map(pkg => pkg.name) };
}
