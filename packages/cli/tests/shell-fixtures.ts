import {
	dirname, join, resolve,
} from 'path';
import { pathToFileURL } from 'url';
import { assertDefined } from '@package-pal/util';
import {
	afterAll, beforeAll,
} from 'bun:test';
import {
	createWorkspace, removeWorkspace, writePackage,
} from './fixtures.ts';
import { runProcess } from './process.ts';

export const createShellFixture = () => {
	let workspace: string | undefined;
	beforeAll(async () => {
		const root = createWorkspace();
		workspace = root;
		await writePackage(root, 'shell-package');
		await Bun.write(join(root, 'shell-package/print env.ts'),
			'console.log("PACKAGE_ENV:" + process.env.PP_PACKAGE_NAME + ":" + process.env.PP_PACKAGE_DIR);');
		await Bun.write(join(root, 'ppal.config.ts'), 'export default { logLevel: "silent" };');
		await Bun.write(join(root, 'shell-runner.ts'),
			`
import { readPackagePalConfig, getPackageGraphs, getPackageOrder, forEachPackage } from ${JSON.stringify(pathToFileURL(resolve(import.meta.dirname, '../../core/src/index.ts')).href)};
import { join } from 'path';
const { config } = await readPackagePalConfig({ overrideConfigPath: join(import.meta.dirname, 'ppal.config.ts') });
const packageData = [{ name: 'shell-package', dir: join(import.meta.dirname, 'shell-package'), path: join(import.meta.dirname, 'shell-package/package.json'), rawContent: '' }];
const packageGraphs = getPackageGraphs({ config, packageData });
const packageOrder = getPackageOrder({ config, packageGraphs });
await forEachPackage({ config, packageGraphs, packageOrder, getCommand: () => process.argv[2] });
`);
	});
	afterAll(async () => {
		if (workspace) await removeWorkspace(workspace);
	});
	const runCommand = (command: string, env: Record<string, string | undefined> = {}) => {
		const root = assertDefined(workspace);
		return runProcess([
			process.execPath,
			join(root, 'shell-runner.ts'),
			command,
		], {
			cwd: root,
			env,
		});
	};
	return {
		runCommand,
		get root() { return assertDefined(workspace); },
	};
};

export const shellEnvironment = (shell: string, path: string) => ({
	PATH: dirname(path),
	BASH_VERSION: shell === 'bash' ? 'fixture' : undefined,
	ZSH_VERSION: shell === 'zsh' ? 'fixture' : undefined,
	FISH_VERSION: shell === 'fish' ? 'fixture' : undefined,
	MSYSTEM: undefined,
	MINGW_PREFIX: undefined,
	SHELL: path,
});
