import { resolve } from 'path';
import { styleText } from 'util';
import type {
	BumpPackage,
	Logger,
	PackageData,
	PackageFileEditor,
} from '@package-pal/core';
import {
	defaultPackageVersion,
	PackageAdapter,
	scanPackagePaths,
} from '@package-pal/core';
import {
	assertDefined,
	normalisePath,
	runAsync,
	KeyedTaskQueue,
} from '@package-pal/util';
import {
	bumpMsbuildReferenceVersion,
	getUpdatedReferenceVersion,
} from './functions/bump-msbuild-reference-version.ts';
import { collectPropertiesFromDom } from './functions/collect-properties.ts';
import { findCpmFile } from './functions/find-cpm-file.ts';
import { findAndParsePropertyFilesUpward } from './functions/find-property-files.ts';
import {
	centralVersionInfo,
	parseMsbuild,
	readReferences,
	referenceSources,
} from './functions/parse-msbuild.ts';
import { parseSln } from './functions/parse-sln.ts';
import { processAndYieldProjects } from './functions/process-and-yield-projects.ts';
import { updateMsbuildProperty } from './functions/update-msbuild-property.ts';
import {
	parseProject,
	decodeXml,
} from './functions/xml.ts';
import {
	type MsbuildMetadata,
	type MsbuildProperty,
	type PackageVersionSource,
	getMsbuildMetadata,
	MsbuildScanContext,
} from './types/msbuild-scan-context.ts';
import { PackageVersionSourceType } from './types/package-version-source-type.ts';

const propertyDiscoveryConcurrency = 16;

interface VersionEdit {
	source: PackageVersionSource;
	value: string;
}

const ownVersionEdits = (metadata: MsbuildMetadata, version: string): VersionEdit[] => {
	const suffix = metadata.versionSuffix;
	if (!suffix) return [{
		source: metadata.versionSource,
		value: version,
	}];
	const dash = version.indexOf('-');
	return [
		{
			source: metadata.versionSource,
			value: dash < 0 ? version : version.slice(0, dash),
		},
		{
			source: suffix,
			value: dash < 0 ? '' : version.slice(dash + 1),
		},
	];
};

const storageKey = (source: PackageVersionSource) => JSON.stringify([
	source.type,
	normalisePath(resolve(source.filePath)),
	source.name.toLowerCase(),
]);

export class MsbuildAdapter extends PackageAdapter {
	readonly name = 'msbuild' as const;
	readonly manifestPattern = '*.*proj' as const;
	readonly defaultPatterns = [
		'**/*.sln',
		'**/*.slnx',
		'**/*.*proj',
	];

	private readonly fileMutexes = new KeyedTaskQueue<string>();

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

	private async metadataFor(data: PackageData): Promise<MsbuildMetadata> {
		const existing = getMsbuildMetadata(data);
		if (existing?.references instanceof Map) return existing;
		const context = new MsbuildScanContext();
		const properties = new Map<string, MsbuildProperty>();
		context.projectProperties.set(normalisePath(data.path), properties);
		await findAndParsePropertyFilesUpward(
			data.path,
			properties,
			context.directoryFiles,
			context.propertyFiles,
		);
		const raw = await this.editor.read(data.path, decodeXml);
		const parsed = parseMsbuild(
			data.path,
			raw,
			parseProject(raw),
			context,
		);
		const metadata = assertDefined(getMsbuildMetadata(parsed));
		data.adapterData = metadata;
		return metadata;
	}

	override async validateBumpPlan(
		bumps: readonly BumpPackage[],
		packages: readonly PackageData[],
		references: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map(),
	): Promise<void> {
		const planned = new Map(bumps.map(bump => [bump.name, bump.version]));
		const targets = new Map<string, {
			owner: string;
			value: string;
		}>();
		const uses: {
			owner: string;
			edit: VersionEdit;
		}[] = [];
		const record = (owner: string, edit: VersionEdit, writing: boolean) => {
			const {
				source,
				value,
			} = edit;
			if (source.type === PackageVersionSourceType.Unresolved) return;
			const key = storageKey(source);
			uses.push({
				owner,
				edit,
			});
			if (writing) targets.set(key, {
				owner,
				value,
			});
		};
		for (const data of packages) {
			const metadata = await this.metadataFor(data);
			const version = planned.get(data.name);
			for (const edit of ownVersionEdits(metadata, version ?? data.version ?? defaultPackageVersion)) {
				if (version && edit.source.type === PackageVersionSourceType.Unresolved)
					throw new Error(`Cannot resolve version expression '${edit.source.value}' in '${data.path}'.`);
				record(
					data.name,
					edit,
					version !== undefined,
				);
			}
			for (const [name, sources] of metadata.references) {
				const next = references.get(data.name)?.get(name);
				for (const source of sources) {
					// Literal reference declarations are package-specific. Only properties can alias other names.
					if (source.type !== PackageVersionSourceType.Property) continue;
					record(
						`${data.name}'s reference to ${name}`,
						{
							source,
							value: next ?? source.value,
						},
						next !== undefined,
					);
				}
			}
		}
		for (const {
			owner,
			edit: {
				source,
				value,
			},
		} of uses) {
			const target = targets.get(storageKey(source));
			if (target && target.value !== value)
				throw new Error(`Cannot bump '${target.owner}' to '${target.value}': MSBuild property '${source.name}' in '${source.filePath}' also controls '${owner}', which requires '${value}'.`);
		}
	}

	async bumpOwnVersion(data: PackageData, version: string, logger?: Logger): Promise<void> {
		const metadata = await this.metadataFor(data);
		const edits = ownVersionEdits(metadata, version);
		for (const { source } of edits)
			if (source.type === PackageVersionSourceType.Unresolved)
				throw new Error(`Cannot resolve version expression '${source.value}'.`);
		await this.applyEdits(
			data,
			edits,
			{ kind: 'own' },
			logger,
		);
		data.version = version;
	}

	async bumpDependencyVersion(
		data: PackageData,
		dependency: string,
		version: string,
		exact: boolean,
		logger?: Logger,
	): Promise<boolean> {
		const metadata = await this.metadataFor(data);
		const sources = metadata.references.get(dependency) ?? [];
		// A bump hook or an editor may have redirected this reference since the workspace scan.
		const project = parseProject(await this.editor.readForParsing(data.path, decodeXml));
		const projectPath = normalisePath(data.path);
		const properties = new Map(metadata.properties.entries().filter(([, prop]) => prop.filePath !== projectPath));
		collectPropertiesFromDom(
			project,
			projectPath,
			properties,
		);
		const centralPath = findCpmFile(data.path);
		const central = centralPath ? centralVersionInfo(parseProject(await this.editor.readForParsing(centralPath, decodeXml)), centralPath) : undefined;
		const current = referenceSources(
			dependency,
			readReferences(project).get(dependency),
			data.path,
			central,
			properties,
		);
		const plannedTargets = new Set(sources.map(storageKey));
		const currentTargets = new Set(current.map(storageKey));
		if (currentTargets.size !== plannedTargets.size || !currentTargets.isSubsetOf(plannedTargets))
			throw new Error(`The reference to '${dependency}' in '${data.path}' changed since the scan. Rescan the workspace before bumping.`);
		return this.applyEdits(
			data,
			sources.map(source => ({
				source,
				value: version,
			})),
			{
				kind: 'reference',
				exact,
			},
			logger,
		);
	}

	private async applyEdits(
		data: PackageData,
		edits: VersionEdit[],
		mode: { kind: 'own' } | {
			kind: 'reference';
			exact: boolean;
		},
		logger?: Logger,
	): Promise<boolean> {
		let changed = false;
		for (const [path, fileEdits] of Map.groupBy(edits, edit => edit.source.filePath)) {
			await this.runLocked(path, async () => {
				const raw = await this.editor.read(path, decodeXml);
				let content = raw;
				const observed = new Map<PackageVersionSource, string>();
				for (const {
					source,
					value,
				} of fileEdits) {
					if (source.type === PackageVersionSourceType.Property) {
						const updated = updateMsbuildProperty(
							content,
							source.name,
							value,
						);
						if (updated !== content) logger?.info(`Updating '${path}' MSBuild property '${source.name}' to ${value}.`);
						content = updated;
						observed.set(source, value);
					} else if (source.type === PackageVersionSourceType.Reference) {
						const exact = mode.kind === 'own' || mode.exact;
						const result = bumpMsbuildReferenceVersion(
							content,
							source.name,
							value,
							exact,
							logger,
							data.name,
						);
						content = result.updatedRaw;
						if (mode.kind === 'own') {
							if (!result.versions.has(value) && !result.versions.has(`[${value}]`))
								throw new Error(`No writable version for '${source.name}' in '${path}'.`);
							observed.set(source, value);
						} else {
							const expected = getUpdatedReferenceVersion(
								source.value,
								value,
								exact,
							);
							if (result.versions.has(expected)) observed.set(source, expected);
						}
					}
				}
				if (content !== raw) {
					await this.editor.write(path, content);
					changed = true;
				}
				if (normalisePath(data.path) === path) data.rawContent = content;
				// A sibling can commit the same shared edit first. Report it once per consumer.
				for (const [source, value] of observed) {
					if (source.value !== value) changed = true;
					source.value = value;
				}
			});
		}
		return changed;
	}

	private runLocked<T>(filePath: string, action: () => Promise<T>): Promise<T> {
		return this.fileMutexes.run(normalisePath(resolve(filePath)), action);
	}
}
