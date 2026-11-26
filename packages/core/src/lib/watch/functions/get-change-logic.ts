import { styleText } from 'util';
import { assertDefined } from '@package-pal/util';
import type { Logger } from '../../configuration/types/logger.ts';
import { dfsTraverseGraph } from '../../graph/functions/dfs-traverse-graph.ts';
import { generateTopologicalSortedGroups } from '../../graph/functions/generate-topological-sorted-groups.ts';
import type { PackageGraphs } from '../../graph/types/package-graphs.ts';
import type { PackageOrder } from '../../graph/types/package-order.ts';
import { ChangeAction } from '../types/change-action.ts';
import type { PackageChanges } from '../types/package-changes.ts';
import type { WatchSession } from '../types/watch-session.ts';

export const getChangeLogic = (
	graphs: PackageGraphs,
	order: PackageOrder,
	changes: PackageChanges,
	session: WatchSession | undefined,
	partialProcessing: boolean,
	logger: Logger,
) => {
	const affected = new Set(dfsTraverseGraph(graphs.dependents, [...changes.keys()]).map(pkg => pkg.name));
	const pending = new Set(affected);
	let action: ChangeAction = ChangeAction.Restart;
	if (partialProcessing) {
		for (const name of affected) {
			if (session?.liveWorkers.has(name)) pending.delete(name);
		}
		// An overlapping build or a live dependent needs a fresh dependency barrier.
		const needsRestart = [...pending].some(name => session?.processing.has(name) === true
			|| graphs.dependents.get(name)?.pointsToPackages.values().some(dep => session?.liveWorkers.has(dep) === true));
		if (!needsRestart) action = ChangeAction.Partial;
	}
	const selected = action === ChangeAction.Partial ? pending : affected;
	if (!selected.size) action = ChangeAction.Ignore;

	const groups = order.groups.map(group => group.filter(name => selected.has(name))).filter(group => group.length);
	const blocked = order.circular.filter(name => selected.has(name));
	if (blocked.length) {
		// A subset below a workspace cycle can still have a valid dependency order.
		const remaining = new Map(blocked.map((name) => {
			const node = assertDefined(graphs.dependents.get(name));
			return [name, {
				...node,
				pointsToPackages: new Set([...node.pointsToPackages].filter(dep => selected.has(dep))),
			}];
		}));
		const sorted = generateTopologicalSortedGroups(
			remaining,
			logger,
			true,
		);
		groups.push(...sorted.groups);
		if (sorted.circular.length) groups.push(sorted.circular);
	}
	if (changes.size) logger.debug(styleText('dim', `Changed file paths: ${[...changes.values()].flat().join(', ')}.`));
	logger.debug(styleText('dim', `Determined change action: ${action}.`));
	return {
		action,
		groups,
	};
};
