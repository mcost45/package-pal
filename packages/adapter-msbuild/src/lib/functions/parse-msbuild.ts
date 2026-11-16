import { readFileSync } from 'fs';
import {
	dirname,
	basename,
	resolve,
	extname,
} from 'path';
import type { PackageData } from '@package-pal/core';
import { normalisePath } from '@package-pal/util';
import type { XML } from 'bun';
import type {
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
	const values = properties(root);
	let version
		= elementText(values.find(node => node.name.toLowerCase() === 'version'))
			?? elementText(values.find(node => node.name.toLowerCase() === 'versionprefix'));
	let source: PackageVersionSource = {
		type: version ? PackageVersionSourceType.Inline : PackageVersionSourceType.Default,
		filePath: normalizedPath,
	};
	if (!version) {
		const inherited = propertyMap.get('version') ?? propertyMap.get('versionprefix');
		if (inherited) {
			version = inherited.value;
			source = {
				type: PackageVersionSourceType.Property,
				name: propertyMap.has('version') ? 'Version' : 'VersionPrefix',
				filePath: inherited.filePath,
			};
		}
	}

	if (!version) {
		const cpmPath = findCpmFile(path, context.cpmPaths);
		if (cpmPath) {
			let versions = context.cpmVersions.get(cpmPath);
			if (!versions) {
				const cpmRoot = parseProject(readFileSync(cpmPath));
				versions = new Map<string, string>();
				for (const node of walkElements(cpmRoot)) {
					if (node.name.toLowerCase() !== 'packageversion') continue;
					const packageName = attribute(node, 'Include') ?? attribute(node, 'Update');
					const value
						= attribute(node, 'Version')
							?? elementText(elements(node).find(child => child.name.toLowerCase() === 'version'));
					if (packageName && value && !versions.has(packageName)) versions.set(packageName, value);
				}
				context.cpmVersions.set(cpmPath, versions);
			}
			version = versions.get(name);
			if (version) {
				version = version.trim().replace(/^\[([^,\]]+)\]$/, '$1');
				source = {
					type: PackageVersionSourceType.CpmLiteral,
					name,
					filePath: normalisePath(cpmPath),
				};
			}
		}
	}

	const visitedProperties = new Set<string>();
	while (version?.includes('$')) {
		const propertyName = /^\$\(([^)]+)\)$/.exec(version.trim())?.[1];
		const property = propertyName ? propertyMap.get(propertyName.toLowerCase()) : undefined;
		if (!property || !propertyName || visitedProperties.has(propertyName.toLowerCase())) {
			source = {
				type: PackageVersionSourceType.Unresolved,
				expression: version,
				filePath: source.filePath,
			};
			break;
		}
		visitedProperties.add(propertyName.toLowerCase());
		version = property.value;
		source = {
			type: PackageVersionSourceType.Property,
			name: propertyName,
			filePath: property.filePath,
		};
	}
	const metadata: MsbuildMetadata = {
		adapter: 'msbuild',
		properties: propertyMap,
		versionSource: source,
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
		version: version ?? '1.0.0',
		localDependencies,
	};
};
