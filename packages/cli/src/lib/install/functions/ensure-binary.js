import { chmodSync } from 'fs';
import { join } from 'path';
import { loadMissingBinary } from './load-missing-binary.js';
import { validateBinaryVersion } from './validate-binary-version.js';

export const BinarySource = {
	Installed: 'Installed',
	Cached: 'Cached',
	Downloaded: 'Downloaded',
};

/**
 * Resolves only validated executables. A present file alone is never an installed binary.
 * @param {{ targetBinPath: string | null, expectedVersion: string, binExecutableName: string, targetPackage: string, outputBinDir: string }} options
 */
export const ensureBinary = async ({
	targetBinPath,
	expectedVersion,
	binExecutableName,
	targetPackage,
	outputBinDir,
}) => {
	const cachedPath = join(
		outputBinDir,
		'source',
		'bin',
		binExecutableName,
	);
	for (const candidate of [{
		source: BinarySource.Installed,
		path: targetBinPath,
	}, {
		source: BinarySource.Cached,
		path: cachedPath,
	}]) {
		if (!candidate.path) continue;
		try {
			chmodSync(candidate.path, 0o755);
			validateBinaryVersion(expectedVersion, candidate.path);
			return {
				...candidate,
				path: candidate.path,
			};
		} catch {
			// Missing, stale, or corrupt candidates fall through to a verified download.
		}
	}
	await loadMissingBinary({
		binExecutableName,
		targetPackage,
		outputBinDir: join(
			outputBinDir,
			'source',
			'bin',
		),
	});
	return {
		source: BinarySource.Downloaded,
		path: cachedPath,
	};
};
