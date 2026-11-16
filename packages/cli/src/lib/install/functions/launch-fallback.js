import { ensureBinary } from './ensure-binary.js';
import { exec } from './exec.js';
import { getPathInfo } from './get-path-info.js';
import { getPlatformInfo } from './get-platform-info.js';

export const launchFallback = async () => {
	const {
		platform,
		targetPackage,
	} = getPlatformInfo();
	const paths = getPathInfo({
		platform,
		targetPackage,
	});
	const binary = await ensureBinary({
		...paths,
		targetPackage,
	});
	return exec(binary.path);
};
