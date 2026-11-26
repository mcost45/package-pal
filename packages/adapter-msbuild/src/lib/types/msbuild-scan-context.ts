import type { PackageData } from '@package-pal/core';
import type { PackageVersionSourceType } from './package-version-source-type.ts';

export interface MsbuildProperty {
	value: string;
	filePath: string;
}

export interface PackageVersionSource extends MsbuildProperty {
	type: PackageVersionSourceType;
	name: string;
}

export interface MsbuildMetadata {
	adapter: 'msbuild';
	properties: Map<string, MsbuildProperty>;
	versionSource: PackageVersionSource;
	versionSuffix?: PackageVersionSource;
	references: Map<string, PackageVersionSource[]>;
}

export interface CentralPackageVersions {
	filePath: string;
	enabled: boolean;
	versions: Map<string, string[]>;
}

export const getMsbuildMetadata = (data: PackageData): MsbuildMetadata | undefined => {
	const value = data.adapterData;
	return typeof value === 'object' && value !== null && 'adapter' in value && value.adapter === 'msbuild'
		? (value as MsbuildMetadata)
		: undefined;
};

/** Caches are private to one scan; edit metadata travels with each package result. */
export class MsbuildScanContext {
	readonly pathToName = new Map<string, string>();
	readonly yieldedPaths = new Set<string>();
	readonly projectProperties = new Map<string, Map<string, MsbuildProperty>>();
	readonly directoryFiles = new Map<string, Promise<string[]>>();
	readonly propertyFiles = new Map<string, Promise<Map<string, string>>>();
	readonly cpmVersions = new Map<string, CentralPackageVersions>();

	readonly cpmPaths = new Map<string, string | null>();
}
