import type { PackageOrder } from '../types/package-order.ts';

/** Dependency groups, followed by circular packages; shared by preview and execution. */
export const getPackageExecutionGroups = (order: PackageOrder, topological = true): string[][] => {
	const groups = order.circular.length ? order.groups.concat([order.circular]) : order.groups;
	return topological ? groups : [groups.flat()];
};
