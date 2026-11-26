import { join } from 'path';
import { noOp } from '@package-pal/util';
import {
	getPackageGraphs,
	readPackagePalConfig,
	SubprocessError,
	watchPackages,
} from '@package-pal/core';

const [
	, ,
	hook,
] = process.argv;
if (hook !== 'onInit' && hook !== 'onBeforePackagesReady') throw new Error('Expected an initialization hook name');

const rootDir = process.cwd();
const path = join(rootDir, 'pkg/package.json');
const packageData = [{
	name: 'pkg',
	dir: 'pkg',
	path,
	rawContent: await Bun.file(path).text(),
}];
const { config } = await readPackagePalConfig({ overrideConfigPath: join(rootDir, 'ppal.config.ts') });
let becameReady = false;
config.watch.hooks[hook] = () => 'exit 7';
config.watch.hooks.onPackagesReady = () => {
	becameReady = true;
};

const handle = watchPackages({
	config,
	rootDir,
	packageData,
	packageGraphs: getPackageGraphs({
		config,
		packageData,
	}),
});
try {
	const readiness: unknown = await handle.ready.catch((error: unknown) => error);
	if (!(readiness instanceof SubprocessError)) throw new Error('Expected watch initialization to report a failed command', { cause: readiness });
	const closure: unknown = await handle.closed.catch((error: unknown) => error);
	console.log(JSON.stringify({
		message: readiness.message,
		exitCode: readiness.exitCode,
		phase: handle.phase,
		sameFailure: closure === readiness,
		becameReady,
	}));
} finally {
	await handle.close().catch(noOp);
}
