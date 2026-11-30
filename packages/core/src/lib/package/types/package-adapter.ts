import type { BumpPackage } from '../../configuration/types/bump-package-callback-props.ts';
import type { Logger } from '../../configuration/types/logger.ts';
import type { PackageData } from './package-data.ts';
import { PackageFileEditor } from './package-file-editor.ts';

export interface PackageVersionWrite {
	data: PackageData;
	dependency?: string;
	version: string;
}

export type CommitBumpStage = (logger: Logger, onChanged: (data: PackageData) => void) => Promise<void>;

export abstract class PackageAdapter {
	protected readonly editor: PackageFileEditor;

	constructor(editor = new PackageFileEditor()) {
		this.editor = editor;
	}

	/** Returns isolated adapter state using the supplied preview file editor. */
	createPreview(_editor: PackageFileEditor): PackageAdapter {
		throw new Error(`Adapter '${this.name}' does not support dry-run previews.`);
	}

	/**
	 * Unique identifier for the adapter (e.g., 'package-json', 'msbuild').
	 */
	abstract readonly name: string;

	/**
	 * Glob pattern matching project manifests (e.g., 'package.json', '*.*proj').
	 */
	abstract readonly manifestPattern: string;

	/**
	 * Default package glob patterns to use if none are specified.
	 */
	abstract readonly defaultPatterns: string[];

	/**
	 * Returns true if this adapter detects that it should be used for the current workspace/CWD.
	 */
	abstract detect(cwd: string): Promise<boolean>;

	/**
	 * Scans and parses all package manifests within the specified patterns.
	 * Each adapter chooses the most optimized way to scan and yield packages.
	 */
	abstract scanPackages(patterns: string[], logger: Logger, cwd?: string): AsyncIterable<PackageData>;

	/**
	 * Validates own versions and per-consumer dependency updates before writing.
	 * Adapters with shared version storage can reject conflicting targets here.
	 */
	validateBumpPlan(
		_bumps: readonly BumpPackage[],
		_packages: readonly PackageData[],
		_references?: ReadonlyMap<string, ReadonlyMap<string, string>>,
		_exact?: boolean,
	): void | Promise<void> {
		// Independently stored package versions have no shared-target constraints.
	}

	/** Returns writers in execution order. The first validates the complete plan before writing. */
	prepareBumpStages?(
		bumps: readonly BumpPackage[],
		packages: readonly PackageData[],
		stages: readonly (readonly PackageVersionWrite[])[],
		exact: boolean,
	): Promise<CommitBumpStage[]>;

	/**
	 * Bumps a package's own version in its manifest.
	 */
	abstract bumpOwnVersion(packageData: PackageData, newVersion: string, logger: Logger): Promise<void>;

	/**
	 * Updates a dependent package's manifest to point to the new dependency version.
	 * Returns true if a modification was made.
	 */
	abstract bumpDependencyVersion(
		dependentPackageData: PackageData,
		targetDependencyName: string,
		newVersion: string,
		exact: boolean,
		logger: Logger,
	): Promise<boolean>;
}
