import {
	mkdtempSync,
	rmSync,
} from 'fs';
import {
	join,
	resolve,
	sep,
} from 'path';
import { assertDefined } from '@package-pal/util';
import type { MsbuildAdapter } from '@package-pal/adapter-msbuild';

export const createWorkspace = () => mkdtempSync(join(import.meta.dirname, 'temp-msbuild-'));

export const removeWorkspace = (root: string) => {
	if (!resolve(root).startsWith(resolve(import.meta.dirname) + sep))
		throw new Error('Unexpected fixture path');
	rmSync(root, {
		recursive: true,
		force: true,
	});
};

export const scanProject = async (
	adapter: MsbuildAdapter,
	root: string,
	path = 'Library.csproj',
) => assertDefined((await Array.fromAsync(adapter.scanPackages(
	[path],
	undefined,
	root,
)))[0]);
