import {
	dirname,
	join,
	resolve,
} from 'path';
import { styleText } from 'util';
import type {
	Logger,
	PackageData,
	PackageFileEditor,
} from '@package-pal/core';
import {
	PackageAdapter,
	scanPackagePaths,
} from '@package-pal/core';
import {
	formatUnknownError,
	KeyedTaskQueue,
	normalisePath,
} from '@package-pal/util';
import { semver } from 'bun';
import {
	dependencyFields,
	packageDataFromManifest,
	parsePackageManifest,
	serializePackageJson,
} from './functions/parse-package-json.ts';
import type { PackageManifest } from './functions/parse-package-json.ts';

const updateRange = (range: string, version: string): string => {
	const match = /(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?)$/.exec(range);
	const updated = match
		? range.slice(0, match.index) + version
		: `${range.startsWith('~') ? '~' : '^'}${version}`;
	// Replacing an upper bound (e.g. <2.0.0) must not exclude the new version.
	return semver.satisfies(version, updated) ? updated : `^${version}`;
};

export class PackageJsonAdapter extends PackageAdapter {
	readonly name = 'package-json' as const;
	readonly manifestPattern = 'package.json' as const;
	readonly defaultPatterns = ['packages/*'];
	private readonly fileUpdates = new KeyedTaskQueue<string>();

	override createPreview(editor: PackageFileEditor): PackageJsonAdapter {
		return new PackageJsonAdapter(editor);
	}

	async detect(cwd: string): Promise<boolean> {
		try {
			const file = Bun.file(join(cwd, 'package.json'));
			return await file.exists();
		} catch {
			return false;
		}
	}

	async* scanPackages(
		patterns: string[],
		logger?: Logger,
		cwd?: string,
	): AsyncIterable<PackageData> {
		for await (const path of scanPackagePaths(patterns, cwd)) {
			const packagePath = join(path, 'package.json');
			const dir = dirname(packagePath);

			try {
				logger?.debug(styleText('dim', `Trying to read package.json in '${dir}'.`));
				const file = Bun.file(packagePath);

				if (!file.size) {
					logger?.debug(styleText('dim', `Failed to read package.json in '${dir}' - ${styleText('red', 'File not found or empty')}.`));
					continue;
				}

				const text = await file.text();
				const packageData = packageDataFromManifest(
					packagePath,
					text,
					parsePackageManifest(text),
				);

				logger?.debug(styleText('dim', `Successfully read package.json in '${dir}'.`));
				yield packageData;
			} catch (e: unknown) {
				logger?.debug(styleText('dim', `Failed to read package.json in '${dir}' - ${styleText('red', formatUnknownError(e))}.`));
			}
		}
	}

	async bumpOwnVersion(
		packageData: PackageData,
		newVersion: string,
		logger?: Logger,
	): Promise<void> {
		await this.updateManifest(packageData, (manifest) => {
			if (manifest.version === newVersion) return false;
			logger?.info(`Updating '${packageData.name}' version: ${manifest.version ?? ''} → ${newVersion}.`);
			manifest.version = newVersion;
			return true;
		});
	}

	async bumpDependencyVersion(
		dependentPackageData: PackageData,
		targetDependencyName: string,
		newVersion: string,
		exact: boolean,
		logger?: Logger,
	): Promise<boolean> {
		return this.updateManifest(dependentPackageData, (manifest) => {
			let modified = false;

			for (const field of dependencyFields) {
				const entry = manifest[field];
				if (!entry || !Object.hasOwn(entry, targetDependencyName)) continue;
				const depVersion = entry[targetDependencyName];
				if (depVersion === undefined) {
					continue;
				}

				const prefix = depVersion.startsWith('workspace:') ? 'workspace:' : '';
				const cleanRange = depVersion.slice(prefix.length);
				// Protocols, paths, aliases and Git shorthands select a source independently of its version.
				if (/[:/\\@#]/.test(cleanRange) || /^\.\.?$|\.(?:tgz|tar\.gz)$/i.test(cleanRange)) continue;

				const canOptimize = /\d/.test(cleanRange);

				if (
					exact
						? cleanRange === newVersion
						: canOptimize && semver.satisfies(newVersion, cleanRange)
				) {
					logger?.debug(styleText('dim', `Skipping '${dependentPackageData.name}': ${field} version '${depVersion}' already satisfies '${newVersion}'.`));
					continue;
				}

				const updatedVersion = prefix + (exact ? newVersion : updateRange(cleanRange, newVersion));
				if (updatedVersion === depVersion) continue;
				entry[targetDependencyName] = updatedVersion;
				logger?.info(`Updating '${dependentPackageData.name}' ${field} '${targetDependencyName}': ${depVersion} → ${updatedVersion}.`);
				modified = true;
			}

			return modified;
		});
	}

	private async updateManifest(packageData: PackageData, update: (manifest: PackageManifest) => boolean): Promise<boolean> {
		const path = normalisePath(resolve(packageData.path));
		return this.fileUpdates.run(path, async () => {
			const raw = await this.editor.read(path);
			const manifest = parsePackageManifest(raw);
			const modified = update(manifest);
			const updated = modified ? serializePackageJson(manifest, raw) : raw;
			if (modified) await this.editor.write(path, updated);
			Object.assign(packageData, packageDataFromManifest(
				packageData.path,
				updated,
				manifest,
			));
			return modified;
		});
	}
}
