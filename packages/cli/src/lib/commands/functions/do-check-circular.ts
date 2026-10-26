import {
	getPackageCircularDependencyPaths,
	getPackageOrder,
} from '@package-pal/core';
import type { Flags } from '../check-circular.ts';
import type { CliContext } from '../common.ts';
import { loadWorkspace } from './load-workspace.ts';

export default async function (this: CliContext, flags: Flags) {
	const {
		config, packageGraphs,
	} = await loadWorkspace(flags);
	const packageOrder = getPackageOrder({
		config,
		packageGraphs,
	});
	const circularDependencyPaths = getPackageCircularDependencyPaths({
		config,
		packageGraphs,
		packageOrder,
	});
	const data = { cycles: circularDependencyPaths };
	this.output.data = data;

	if (circularDependencyPaths.length) {
		if (!flags.error) {
			config.logger.warn('Found circular dependencies.');
			return data;
		}

		throw new Error('Found circular dependencies.');
	}

	config.logger.info('No circular dependencies found.');
	return data;
}
