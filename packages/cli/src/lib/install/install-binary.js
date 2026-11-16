import { getPathInfo } from './functions/get-path-info.js';
import { getPlatformInfo } from './functions/get-platform-info.js';
import { prepareBinary } from './functions/prepare-binary.js';

try {
	const {
		platform,
		targetPackage,
	} = getPlatformInfo();

	const {
		outputBinDir,
		binExecutableName,
		outputBinPath,
		targetBinPath,
		expectedVersion,
	} = getPathInfo({
		platform,
		targetPackage,
	});

	await prepareBinary({
		platform,
		binExecutableName,
		targetPackage,
		expectedVersion,
		targetBinPath,
		outputBinDir,
		outputBinPath,
	});
} catch (e) {
	throw new Error('Post install failed to install CLI binary.', { cause: e });
}
