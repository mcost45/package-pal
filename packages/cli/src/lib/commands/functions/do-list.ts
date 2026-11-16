import { dfsTraverseGraph } from '@package-pal/core';
import { InvalidArgumentError } from '../../output.ts';
import type { Flags } from '../list.ts';
import { generateGraphTree } from './generate-graph-tree.ts';
import {
	loadWorkspace,
	serializePackages,
} from './load-workspace.ts';

export default async (flags: Flags, packageName?: string) => {
	const {
		config,
		rootDir,
		packageData,
		packageGraphs,
		comparePackages,
	} = await loadWorkspace(flags);
	if (packageName && !packageGraphs.dependencies.has(packageName)) {
		throw new InvalidArgumentError(`Package "${packageName}" not found in the workspace.`);
	}
	if (flags.json) {
		const graph = flags.reverse ? packageGraphs.dependencies : packageGraphs.dependents;
		const selected = packageName ? new Set([...dfsTraverseGraph(graph, packageName)].map(pkg => pkg.name)) : undefined;
		return {
			direction: flags.reverse ? 'dependencies' : 'dependents',
			packages: serializePackages(
				selected ? packageData.filter(pkg => selected.has(pkg.name)) : packageData,
				packageGraphs,
				rootDir,
				comparePackages,
			),
		};
	}

	const tree = generateGraphTree({
		packageGraphs,
		comparePackages,
		dependents: !flags.reverse,
		full: flags.full,
		packageName,
	});

	config.logger.info(tree);
};
