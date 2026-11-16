import { readdir } from 'fs/promises';
import {
	dirname,
	join,
	resolve,
} from 'path';
import {
	normalisePath,
	getCachedPromise,
} from '@package-pal/util';
import { collectPropertiesFromDom } from './collect-properties.ts';
import {
	decodeXml,
	parseProject,
} from './xml.ts';

export const findAndParsePropertyFilesUpward = async (
	projectPath: string,
	propertyMap: Map<
		string,
		{
			value: string;
			filePath: string;
		}
	>,
	directoryPropertyFilesCache: Map<string, Promise<string[]>>,
	propertyFileCache: Map<string, Promise<Map<string, string>>>,
) => {
	let currentDir = dirname(resolve(projectPath));
	let previousDir = '';

	while (currentDir !== previousDir) {
		try {
			const directory = currentDir;
			const files = await getCachedPromise(
				directoryPropertyFilesCache,
				directory,
				async () => {
					const allFiles = (await readdir(directory)).sort();
					const files: string[] = [];
					for (const file of allFiles) {
						const lower = file.toLowerCase();
						if (
							lower === 'directory.build.props'
							|| lower === 'directory.packages.props'
							|| lower.endsWith('.props')
							|| lower.endsWith('.targets')
						) {
							files.push(join(directory, file));
						}
					}
					return files;
				},
			);

			for (const fullPath of files) {
				const normalizedPath = normalisePath(fullPath);
				const fileProps = await getCachedPromise(
					propertyFileCache,
					normalizedPath,
					async () => {
						const fileProps = new Map<string, string>();
						const fileObj = Bun.file(fullPath);
						if (await fileObj.exists()) {
							const text = decodeXml(await fileObj.bytes());
							const dom = parseProject(text);
							const tempMap = new Map<
								string,
								{
									value: string;
									filePath: string;
								}
							>();
							collectPropertiesFromDom(
								dom,
								normalizedPath,
								tempMap,
							);
							for (const [key, prop] of tempMap) {
								fileProps.set(key, prop.value);
							}
						}
						return fileProps;
					},
				).catch(() => new Map<string, string>());

				// Merge into project's propertyMap, but ONLY if not already present
				// (to respect inner-to-outer evaluation/precedence!)
				for (const [key, value] of fileProps) {
					if (!propertyMap.has(key)) {
						propertyMap.set(key, {
							value,
							filePath: normalizedPath,
						});
					}
				}
			}
		} catch {
			// Ignore directory read errors
		}
		previousDir = currentDir;
		currentDir = dirname(currentDir);
	}
};
