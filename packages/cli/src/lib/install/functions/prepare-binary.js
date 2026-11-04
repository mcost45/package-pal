import { mkdirSync } from 'fs';
import { ensureBinary } from './ensure-binary.js';
import { linkExistingBinary } from './link-existing-binary.js';

/**
 * @param {{ platform: typeof process.platform, binExecutableName: string, targetPackage: string, expectedVersion: string, targetBinPath: string | null, outputBinDir: string, outputBinPath: string }} options
 */
export const prepareBinary = async (options) => {
	mkdirSync(options.outputBinDir, { recursive: true });
	const binary = await ensureBinary(options);
	// Windows keeps its JavaScript launcher; Unix can atomically replace it with a link.
	if (options.platform !== 'win32')
		linkExistingBinary({
			platform: options.platform,
			targetBinPath: binary.path,
			outputBinPath: options.outputBinPath,
		});
};
