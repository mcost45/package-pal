import { rmSync } from 'fs';
import {
	dirname,
	resolve,
} from 'path';

/**
 * @param {string} stage
 * @param {string} parent
 */
export const removeStagingDirectory = (stage, parent) => {
	if (dirname(resolve(stage)) !== resolve(parent)) throw new Error('Unexpected binary staging directory.');
	rmSync(stage, {
		recursive: true,
		force: true,
	});
};
