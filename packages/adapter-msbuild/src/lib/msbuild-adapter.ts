import { resolve } from 'path';
import { styleText } from 'util';
import type {
	BumpPackage,
	Logger,
	PackageData,
	PackageFileEditor,
} from '@package-pal/core';
import {
	PackageAdapter,
	scanPackagePaths,
} from '@package-pal/core';
import {
	normalisePath,
	runAsync,
	KeyedTaskQueue,
} from '@package-pal/util';
import type { XML } from 'bun';
import { analyzeCpmFile } from './functions/analyze-cpm-file.ts';
import { bumpMsbuildReferenceVersion } from './functions/bump-msbuild-reference-version.ts';
import { bumpMsbuildVersion } from './functions/bump-msbuild-version.ts';
import { findCpmFile } from './functions/find-cpm-file.ts';
import { findAndParsePropertyFilesUpward } from './functions/find-property-files.ts';
import { parseMsbuild } from './functions/parse-msbuild.ts';
import { parseSln } from './functions/parse-sln.ts';
import { processAndYieldProjects } from './functions/process-and-yield-projects.ts';
import { updateMsbuildProperty } from './functions/update-msbuild-property.ts';
import {
	attribute,
	parseProject,
	decodeXml,
	elementText,
	elements,
	walkElements,
} from './functions/xml.ts';
import {
	getMsbuildMetadata,
	MsbuildScanContext,
} from './types/msbuild-scan-context.ts';
import { PackageVersionSourceType } from './types/package-version-source-type.ts';

const propertyDiscoveryConcurrency = 16;

const extractReferenceVersion = (root: XML.Node, packageName: string): string | undefined => {
	for (const node of walkElements(root)) {
		if (!['packagereference', 'packageversion'].includes(node.name.toLowerCase())) continue;
		if (attribute(node, 'Include') === packageName || attribute(node, 'Update') === packageName) {
			return (
				attribute(node, 'Version')
				?? elementText(elements(node).find(child => child.name.toLowerCase() === 'version'))
			);
		}
	}
	return undefined;
};

export class MsbuildAdapter extends PackageAdapter {
	readonly name = 'msbuild' as const;
	readonly manifestPattern = '*.*proj' as const;
	readonly defaultPatterns = [
		'**/*.sln',
		'**/*.slnx',
		'**/*.*proj',
	];

	private readonly fileMutexes = new KeyedTaskQueue<string>();
	private readonly dependencyVersionChanges = new Map<string, Map<string, string>>();

	override createPreview(editor: PackageFileEditor): MsbuildAdapter {
		return new MsbuildAdapter(editor);
	}

	async detect(cwd: string): Promise<boolean> {
		try {
			const scanPatterns = [
				'*.sln',
				'*/*.sln',
				'*.slnx',
				'*/*.slnx',
				this.manifestPattern,
				`*/${this.manifestPattern}`,
			];

			for (const pattern of scanPatterns) {
				const glob = new Bun.Glob(pattern);
				for await (const _ of glob.scan({ cwd })) {
					return true;
				}
			}

			return false;
		} catch {
			return false;
		}
	}

	async* scanPackages(
		patterns: string[],
		logger?: Logger,
		cwd?: string,
	): AsyncIterable<PackageData> {
		const context = new MsbuildScanContext();

		const discoveredPaths: string[] = [];
		for await (const path of scanPackagePaths(patterns, cwd)) {
			discoveredPaths.push(path);
		}

		const localSolutionProjectsCache = new Map<string, string[]>();
		const projectPropertyPromises = new Map<string, Promise<void>>();
		const loadProjectProperties = (path: string) => {
			const normalisedPath = normalisePath(path);
			const cached = projectPropertyPromises.get(normalisedPath);
			if (cached) return cached;

			const propertyMap = new Map<
				string,
				{
					value: string;
					filePath: string;
				}
			>();
			context.projectProperties.set(normalisedPath, propertyMap);
			const promise = findAndParsePropertyFilesUpward(
				path,
				propertyMap,
				context.directoryFiles,
				context.propertyFiles,
			);
			projectPropertyPromises.set(normalisedPath, promise);
			return promise;
		};

		// Discover and parse all property files first (concurrently)
		const propertyTasks = discoveredPaths.map(path => async () => {
			const lowerPath = path.toLowerCase();
			if (lowerPath.endsWith('.sln') || lowerPath.endsWith('.slnx')) {
				logger?.debug(styleText('dim', `Parsing solution file '${path}'...`));
				const slnProjects = await parseSln([path], logger);
				localSolutionProjectsCache.set(path, slnProjects);
				for (const proj of slnProjects) {
					await loadProjectProperties(proj);
				}
				return;
			}
			if (!lowerPath.endsWith('proj')) return;
			await loadProjectProperties(path);
		});

		await runAsync(propertyTasks, propertyDiscoveryConcurrency);

		for (const path of discoveredPaths) {
			const lowerPath = path.toLowerCase();
			if (lowerPath.endsWith('.sln') || lowerPath.endsWith('.slnx')) {
				logger?.debug(styleText('dim', `Retrieving cached projects for solution file '${path}'...`));
				const slnProjects = localSolutionProjectsCache.get(path) ?? [];
				yield* processAndYieldProjects(
					slnProjects,
					context,
					logger,
				);
				continue;
			}
			if (lowerPath.endsWith('proj')) {
				yield* processAndYieldProjects(
					[path],
					context,
					logger,
				);
				continue;
			}
			// Backward compatibility for directory paths like packages/*
			const glob = new Bun.Glob(this.manifestPattern);
			const matchedPaths: string[] = [];
			for await (const manifestPath of glob.scan({
				cwd: path,
				absolute: true,
			})) {
				matchedPaths.push(manifestPath);
			}
			if (!matchedPaths.length) continue;

			const compatTasks = matchedPaths.map(path => () => loadProjectProperties(path));
			await runAsync(compatTasks, propertyDiscoveryConcurrency);
			yield* processAndYieldProjects(
				matchedPaths,
				context,
				logger,
			);
		}
	}

	override validateBumpPlan(bumps: readonly BumpPackage[], packages: readonly PackageData[]): void {
		this.dependencyVersionChanges.clear();
		const byPath = new Map(packages.map(data => [normalisePath(data.path), data]));
		const plannedPaths = new Set(bumps.map(bump => normalisePath(bump.path)));
		const targets = new Map<string, BumpPackage>();
		for (const bump of bumps) {
			const data = byPath.get(normalisePath(bump.path));
			const property = data ? getMsbuildMetadata(data)?.versionSource : undefined;
			if (property?.type === PackageVersionSourceType.Unresolved)
				throw new Error(`Cannot resolve version expression '${property.expression}' in '${bump.path}'.`);
			if (property?.type !== PackageVersionSourceType.Property) continue;
			const key = JSON.stringify([normalisePath(resolve(property.filePath)), property.name.toLowerCase()]);
			const previous = targets.get(key);
			if (previous && previous.version !== bump.version) {
				throw new Error(`Cannot bump '${previous.name}' to ${previous.version} and '${bump.name}' to ${bump.version}: both use MSBuild property '${property.name}' in '${property.filePath}'. Use the same target version or separate version properties.`);
			}
			targets.set(key, bump);
		}
		for (const data of packages) {
			if (plannedPaths.has(normalisePath(data.path))) continue;
			const property = getMsbuildMetadata(data)?.versionSource;
			if (property?.type !== PackageVersionSourceType.Property) continue;
			const key = JSON.stringify([normalisePath(resolve(property.filePath)), property.name.toLowerCase()]);
			const target = targets.get(key);
			if (target && data.version !== target.version) {
				throw new Error(`Cannot bump '${target.name}' to ${target.version}: MSBuild property '${property.name}' in '${property.filePath}' also controls '${data.name}', which is outside the bump plan. Include all affected packages in a compatible cascade or use separate version properties.`);
			}
		}
	}

	async bumpOwnVersion(
		packageData: PackageData,
		newVersion: string,
		logger?: Logger,
	): Promise<void> {
		let metadata = getMsbuildMetadata(packageData);
		if (!metadata) {
			const context = new MsbuildScanContext();
			const properties = new Map<
				string,
				{
					value: string;
					filePath: string;
				}
			>();
			context.projectProperties.set(normalisePath(packageData.path), properties);
			await findAndParsePropertyFilesUpward(
				packageData.path,
				properties,
				context.directoryFiles,
				context.propertyFiles,
			);
			const raw = await this.editor.read(packageData.path, decodeXml);
			const parsed = parseMsbuild(
				packageData.path,
				raw,
				parseProject(raw),
				context,
			);
			metadata = getMsbuildMetadata(parsed);
			packageData.adapterData = metadata;
		}
		const property = metadata?.versionSource;
		if (property?.type === PackageVersionSourceType.Unresolved)
			throw new Error(`Cannot resolve version expression '${property.expression}'.`);

		if (
			!property
			|| property.type === PackageVersionSourceType.Inline
			|| property.type === PackageVersionSourceType.Default
		) {
			return this.runLocked(packageData.path, async () => {
				const raw = await this.editor.read(packageData.path, decodeXml);
				const updatedRaw = bumpMsbuildVersion(raw, newVersion);
				logger?.info(`Updating '${packageData.name}' project version: ${packageData.version ?? ''} → ${newVersion}.`);
				await this.editor.write(packageData.path, updatedRaw);
				packageData.rawContent = updatedRaw;
				packageData.version = newVersion;
			});
		}

		return this.runLocked(property.filePath, async () => {
			const raw = await this.editor.read(property.filePath, decodeXml);

			switch (property.type) {
				case PackageVersionSourceType.Property:
					const updatedRaw = updateMsbuildProperty(
						raw,
						property.name,
						newVersion,
					);
					logger?.info(`Updating '${property.filePath}' MSBuild property '${property.name}': ${packageData.version ?? ''} → ${newVersion}.`);
					await this.editor.write(property.filePath, updatedRaw);

					const mapped = metadata?.properties.get(property.name.toLowerCase());
					if (mapped) mapped.value = newVersion;
					packageData.version = newVersion;
					return;

				case PackageVersionSourceType.CpmLiteral:
					const result = bumpMsbuildReferenceVersion(
						raw,
						property.name,
						newVersion,
						true,
						logger,
						'Directory.Packages.props',
					);
					if (result) {
						logger?.debug(styleText('dim', `Updated backing CPM literal version for '${property.name}' in '${property.filePath}' to [${newVersion}].`));
						await this.editor.write(property.filePath, result.updatedRaw);
						this.trackDependencyVersionChange(
							property.filePath,
							property.name,
							newVersion,
						);
					} else if (
						extractReferenceVersion(parseProject(raw), property.name)?.replace(/^\[|\]$/g, '')
						!== newVersion
					) {
						throw new Error(`No writable version for '${property.name}' in '${property.filePath}'.`);
					}
					packageData.version = newVersion;
			}
		});
	}

	async bumpDependencyVersion(
		dependentPackageData: PackageData,
		targetDependencyName: string,
		newVersion: string,
		exact: boolean,
		logger?: Logger,
	): Promise<boolean> {
		const projectPropertyMap = getMsbuildMetadata(dependentPackageData)?.properties;
		let referencePath = dependentPackageData.path;
		let referenceRoot = parseProject(await this.editor.readForParsing(referencePath, decodeXml));
		const cpmPath = findCpmFile(referencePath);
		if (cpmPath) {
			const cpmRoot = parseProject(await this.editor.readForParsing(cpmPath, decodeXml));
			const status = analyzeCpmFile(cpmRoot, targetDependencyName);
			if (status.enabled && status.hasPackage) {
				referencePath = cpmPath;
				referenceRoot = cpmRoot;
			}
		}

		const currentRefVersion = extractReferenceVersion(referenceRoot, targetDependencyName);
		const propName = currentRefVersion
			? /^\$\(([^)]+)\)$/.exec(currentRefVersion.trim())?.[1]
			: undefined;
		const resolvedProp = propName ? projectPropertyMap?.get(propName.toLowerCase()) : undefined;
		// Resolve the destination before locking: a property can live in the reference file itself.
		const destination = resolvedProp?.filePath ?? referencePath;
		return this.runLocked(destination, async () => {
			const raw = await this.editor.read(destination, decodeXml);
			let updatedRaw: string;
			if (resolvedProp && propName) {
				updatedRaw = updateMsbuildProperty(
					raw,
					propName,
					newVersion,
				);
				logger?.debug(styleText('dim', `Updating backing MSBuild property '${propName}' in '${destination}' to ${newVersion}...`));
			} else {
				const result = bumpMsbuildReferenceVersion(
					raw,
					targetDependencyName,
					newVersion,
					exact,
					logger,
					dependentPackageData.name,
				);
				if (!result) {
					// Another package may already have updated this shared reference.
					return (
						this.dependencyVersionChanges
							.get(normalisePath(destination))
							?.get(targetDependencyName) === newVersion
					);
				}
				updatedRaw = result.updatedRaw;
			}

			await this.editor.write(destination, updatedRaw);
			if (resolvedProp) resolvedProp.value = newVersion;
			this.trackDependencyVersionChange(
				destination,
				targetDependencyName,
				newVersion,
			);
			if (normalisePath(destination) === normalisePath(dependentPackageData.path)) {
				dependentPackageData.rawContent = updatedRaw;
			}
			return true;
		});
	}

	private trackDependencyVersionChange(
		filePath: string,
		packageName: string,
		version: string,
	) {
		const path = normalisePath(filePath);
		const versions = this.dependencyVersionChanges.get(path) ?? new Map<string, string>();
		versions.set(packageName, version);
		this.dependencyVersionChanges.set(path, versions);
	}

	private runLocked<T>(filePath: string, action: () => Promise<T>): Promise<T> {
		return this.fileMutexes.run(normalisePath(resolve(filePath)), action);
	}
}
