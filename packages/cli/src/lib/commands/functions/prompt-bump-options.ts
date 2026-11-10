import {
	cancel, group,
} from '@clack/prompts';
import type {
	BumpVersionType, PackageData, PackageGraphs,
} from '@package-pal/core';
import { assertDefined } from '@package-pal/util';
import { selectBumpVersionType } from './select-bump-version-type.ts';
import { selectCascadeBumpVersionType } from './select-cascade-bump-version-type.ts';
import { selectPackage } from './select-package.ts';

class BumpCancelledError extends Error {}

export const promptBumpOptions = async (options: {
	packageName: string | undefined;
	type: BumpVersionType | undefined;
	cascade: BumpVersionType | undefined;
	preId: string;
	packageData: PackageData[];
	packageGraphs: PackageGraphs;
	rootDir: string;
}) => {
	try {
		return await group<{
			packageName: string | symbol;
			type: BumpVersionType | symbol;
			cascade: BumpVersionType | symbol | undefined;
		}>({
			packageName: () => Promise.resolve(options.packageName ?? selectPackage(options.packageData, options.rootDir)),
			type: ({ results }) => Promise.resolve(options.type
				?? selectBumpVersionType(assertDefined(options.packageGraphs.dependencies.get(assertDefined(results.packageName))).packageData,
					options.preId)),
			cascade: ({ results }) => {
				if (options.cascade !== undefined) return Promise.resolve(options.cascade);
				if (
					!options.packageGraphs.dependents.get(assertDefined(results.packageName))
						?.pointsToPackages.size
				)
					return;
				return selectCascadeBumpVersionType();
			},
		},
		{ onCancel: () => {
			throw new BumpCancelledError();
		} });
	} catch (error) {
		if (!(error instanceof BumpCancelledError)) throw error;
		cancel('Bump cancelled. No files changed.');
	}
};
