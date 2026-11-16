import { isDeepStrictEqual } from 'util';
import {
	getPackageGraphs,
	previewBumpPackageVersion,
	readPackageData,
} from '@package-pal/core';
import type {
	BumpPackageVersionOptions,
	PackageData,
} from '@package-pal/core';
import { getAdapter } from './get-adapter.ts';

/** Recheck the approved workspace, edit targets, and file bytes before applying. */
export const revalidateBumpPreview = async ({
	options,
	packageData,
	rootDir,
	preview,
}: {
	options: BumpPackageVersionOptions;
	packageData: PackageData[];
	rootDir: string;
	preview: Awaited<ReturnType<typeof previewBumpPackageVersion>>;
}): Promise<BumpPackageVersionOptions> => {
	const { config } = options;
	// Rescan with fresh adapter state to detect changed versions, graph
	// inputs, and packages added or removed while confirmation was open.
	const currentAdapter = await getAdapter(
		config.adapter,
		rootDir,
		config.logger,
	);
	const currentPackages = await readPackageData({
		config,
		rootDir,
		adapter: currentAdapter,
	});
	const originalPackages = new Map(packageData.map(pkg => [pkg.name, pkg]));
	if (currentPackages.length !== originalPackages.size
		|| currentPackages.some(pkg => !isDeepStrictEqual(pkg, originalPackages.get(pkg.name)))) {
		throw new Error('Workspace files changed since the bump preview. No changes were applied.');
	}
	const currentOptions = {
		...options,
		adapter: currentAdapter,
		packageGraphs: getPackageGraphs({
			config,
			packageData: currentPackages,
		}),
	};
	// Discovery can change edit targets without changing PackageData,
	// for example when a nearer CPM file is created during confirmation.
	const currentPreview = await previewBumpPackageVersion(currentOptions);
	if (!isDeepStrictEqual(currentPreview.files, preview.files)) {
		throw new Error('Bump plan changed since the bump preview. No changes were applied.');
	}
	// This also covers shared files and compatible references whose
	// contents were read by the preview without producing an edit.
	await preview.validate();
	await currentPreview.validate();
	return currentOptions;
};
