import { forEachPackage } from '@package-pal/core';
import type { Flags } from '../for-each.ts';
import { loadWorkspace } from './load-workspace.ts';

export default async (flags: Flags, rawCommand: string) => {
	const {
		config, packageData, packageGraphs, packageOrder,
	} = await loadWorkspace(flags);

	await forEachPackage({
		packageGraphs,
		packageOrder,
		getCommand: () => rawCommand,
		concurrency: flags.concurrency,
		topological: flags.topological,
		config,
	});
	return {
		command: rawCommand,
		packages: packageData.map(pkg => pkg.name),
	};
};
