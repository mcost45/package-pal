import { readFileSync } from 'fs';
import {
	dirname,
	basename,
	resolve,
	extname,
} from 'path';
import type { PackageData } from '@package-pal/core';
import { defaultPackageVersion } from '@package-pal/core';
import { normalisePath } from '@package-pal/util';
import type { XML } from 'bun';
import type {
	CentralPackageVersions,
	MsbuildMetadata,
	MsbuildProperty,
	MsbuildScanContext,
	PackageVersionSource,
} from '../types/msbuild-scan-context.ts';
import { PackageVersionSourceType } from '../types/package-version-source-type.ts';
import { collectPropertiesFromDom } from './collect-properties.ts';
import { findCpmFile } from './find-cpm-file.ts';
import { resolveMsbuildName } from './resolve-msbuild-name.ts';
import {
	attribute,
	parseProject,
	elementText,
	elements,
	properties,
	walkElements,
} from './xml.ts';

const resolveProjectReferenceName = (projectPath: string, pathToName: Map<string, string>): string => {
	const path = normalisePath(projectPath);
	const cached = pathToName.get(path);
	if (cached) return cached;
	try {
		const root = parseProject(readFileSync(projectPath));
		const name = resolveMsbuildName(projectPath, root);
		pathToName.set(path, name);
		return name;
	} catch {
		return basename(path, extname(path));
	}
};

/** Follow simple property aliases to the file and property that actually store the value. */
const resolveVersionSource = (source: PackageVersionSource, propertyMap: Map<string, MsbuildProperty>): PackageVersionSource => {
	const visited = new Set<string>();
	while (source.value.includes('$')) {
		const name = /^\$\(([^)]+)\)$/.exec(source.value.trim())?.[1];
		const key = name?.toLowerCase();
		const property = key ? propertyMap.get(key) : undefined;
		if (!name || !key || !property || visited.has(key)) return {
			...source,
			type: PackageVersionSourceType.Unresolved,
		};
		visited.add(key);
		source = {
			...property,
			type: PackageVersionSourceType.Property,
			name,
		};
	}
	return source;
};

export const readReferences = (root: XML.Node, central = false) => {
	const versions = new Map<string, string[]>();
	for (const node of walkElements(root)) {
		const tag = node.name.toLowerCase();
		if (tag !== 'packagereference' && !(central && tag === 'packageversion')) continue;
		const name = attribute(node, 'Include') ?? attribute(node, 'Update');
		if (!name) continue;
		const values = versions.get(name) ?? [];
		const version = attribute(node, 'Version') ?? elementText(elements(node).find(child => child.name.toLowerCase() === 'version'));
		if (version !== undefined) values.push(version);
		versions.set(name, values);
	}
	return versions;
};

export const centralVersionInfo = (root: XML.Node, filePath: string): CentralPackageVersions => {
	const enabled = !properties(root).some(node => node.name.toLowerCase() === 'managepackageversionscentrally' && elementText(node)?.toLowerCase() === 'false');
	return {
		filePath,
		enabled,
		versions: readReferences(root, true),
	};
};

const readCentralVersions = (filePath: string, context: MsbuildScanContext) => {
	const cached = context.cpmVersions.get(filePath);
	if (cached) return cached;
	const result = centralVersionInfo(parseProject(readFileSync(filePath)), filePath);
	context.cpmVersions.set(filePath, result);
	return result;
};

export const referenceSources = (
	name: string,
	projectVersions: string[] | undefined,
	projectPath: string,
	central: CentralPackageVersions | undefined,
	properties: Map<string, MsbuildProperty>,
): PackageVersionSource[] => {
	if (!projectVersions) return [];
	const centralVersions = central?.enabled ? central.versions.get(name) : undefined;
	const filePath = normalisePath(central && centralVersions ? central.filePath : projectPath);
	const versions = centralVersions ?? projectVersions;
	return (versions.length ? versions : ['']).map(value => resolveVersionSource({
		name,
		value,
		filePath,
		type: PackageVersionSourceType.Reference,
	}, properties));
};

export const parseMsbuild = (
	path: string,
	text: string,
	root: XML.Node,
	context: MsbuildScanContext,
): PackageData => {
	const normalizedPath = normalisePath(path);
	const propertyMap = context.projectProperties.get(normalizedPath) ?? new Map<string, MsbuildProperty>();
	collectPropertiesFromDom(
		root,
		normalisePath(path),
		propertyMap,
	);
	const name = resolveMsbuildName(path, root);
	const cpmPath = findCpmFile(path, context.cpmPaths);
	const central = cpmPath ? readCentralVersions(cpmPath, context) : undefined;
	const field = (name: string): PackageVersionSource | undefined => {
		const property = propertyMap.get(name.toLowerCase());
		return property && resolveVersionSource({
			...property,
			name,
			type: PackageVersionSourceType.Property,
		}, propertyMap);
	};

	let source = field('Version');
	let suffix: PackageVersionSource | undefined;
	if (!source) {
		source = field('VersionPrefix');
		suffix = field('VersionSuffix');
	}
	if (!source) {
		const centralVersion = central?.versions.get(name)?.[0];
		source = centralVersion && cpmPath && !suffix
			? resolveVersionSource({
					name,
					value: centralVersion.trim().replace(/^\[([^,\]]+)\]$/, '$1'),
					filePath: normalisePath(cpmPath),
					type: PackageVersionSourceType.Reference,
				}, propertyMap)
			: {
					name: suffix ? 'VersionPrefix' : 'Version',
					value: defaultPackageVersion,
					filePath: normalizedPath,
					type: PackageVersionSourceType.Property,
				};
	}
	const references = new Map<string, PackageVersionSource[]>();
	for (const [dependency, projectVersions] of readReferences(root)) {
		references.set(dependency, referenceSources(
			dependency,
			projectVersions,
			path,
			central,
			propertyMap,
		));
	}
	const metadata: MsbuildMetadata = {
		adapter: 'msbuild',
		properties: propertyMap,
		versionSource: source,
		...(suffix && { versionSuffix: suffix }),
		references,
	};

	const localDependencies: string[] = [];
	for (const node of walkElements(root)) {
		switch (node.name.toLowerCase()) {
			case 'projectreference': {
				const include = attribute(node, 'Include');
				if (!include) continue;
				const referencePath = normalisePath(resolve(dirname(path), normalisePath(include)));
				localDependencies.push(resolveProjectReferenceName(referencePath, context.pathToName));
				break;
			}
			case 'packagereference': {
				const include = attribute(node, 'Include') ?? attribute(node, 'Update');
				if (!include) continue;
				localDependencies.push(include);
				break;
			}
		}
	}

	return {
		adapterData: metadata,
		rawContent: text,
		name,
		path,
		dir: basename(dirname(path)),
		version: suffix?.value ? source.value + '-' + suffix.value : source.value,
		localDependencies,
	};
};
