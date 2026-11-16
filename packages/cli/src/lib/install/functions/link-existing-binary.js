import {
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
} from 'fs';
import {
	dirname,
	join,
	resolve,
} from 'path';
import { removeStagingDirectory } from './remove-staging-directory.js';

/**
 * Stages a link or copy next to its destination before atomically replacing the launcher.
 * @param {{ platform: typeof process.platform, targetBinPath: string, outputBinPath: string }} options
 */
export const linkExistingBinary = ({
	platform,
	targetBinPath,
	outputBinPath,
}) => {
	const parent = dirname(resolve(outputBinPath));
	mkdirSync(parent, { recursive: true });
	const stage = mkdtempSync(join(parent, '.link-'));
	const candidate = join(stage, 'binary');
	const errors = [];
	try {
		const methods
			= platform === 'win32'
				? [linkSync, copyFileSync]
				: [
						symlinkSync,
						linkSync,
						copyFileSync,
					];
		for (const method of methods) {
			try {
				method(resolve(targetBinPath), candidate);
				if (!existsSync(candidate)) throw new Error(`Failed to stage binary using ${method.name}.`);
				renameSync(candidate, outputBinPath);
				return;
			} catch (error) {
				errors.push(error);
				rmSync(candidate, { force: true });
			}
		}
		throw new AggregateError(errors, 'Unable to link CLI binary.');
	} finally {
		removeStagingDirectory(stage, parent);
	}
};
