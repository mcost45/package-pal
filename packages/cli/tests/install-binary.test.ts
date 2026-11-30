import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	readdirSync,
	rmSync,
	symlinkSync,
} from 'fs';
import { unlink } from 'fs/promises';
import { tmpdir } from 'os';
import {
	join,
	resolve,
	sep,
} from 'path';
import { pathToFileURL } from 'url';
import {
	expect,
	test,
} from 'bun:test';
import { c } from 'tar';
import workspacePackage from '../../../package.json';
import utilPackage from '../../util/package.json';
import packageJson from '../package.json';
import { withWorkspace } from './fixtures.ts';
import {
	integrationTestTimeoutMs,
	runProcess,
} from './process.ts';

const node = Bun.which('node');

test('A standalone CLI can bump with an empty or partially cleared cache and no compiler reference packs', () => withWorkspace(async (root) => {
	const entry = resolve(import.meta.dirname, '../src/index.ts');
	const executable = join(root, process.platform === 'win32' ? 'ppal.exe' : 'ppal');
	const build = await runProcess([
		process.execPath,
		'build',
		entry,
		'--compile',
		'--outfile',
		executable,
	], { cwd: root });
	expect(build.code, build.stderr).toBe(0);

	const project = join(root, 'Library.csproj');
	await Bun.write(join(root, 'ppal.config.ts'), 'export default { adapter: "msbuild", packages: "*.csproj" };');
	await Bun.write(project, '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Version>1.0.0</Version></PropertyGroup></Project>');
	const cache = join(root, 'cache');
	const bump = () => runProcess([
		executable,
		'bump',
		'Library',
		'patch',
		'--json',
	], {
		cwd: root,
		env: {
			XDG_CACHE_HOME: cache,
			NetCoreTargetingPackRoot: join(root, 'empty-packs'),
		},
	});
	const first = await bump();
	expect(first.code, first.stdout + first.stderr).toBe(0);
	for await (const path of new Bun.Glob('**/*.dll').scan({
		cwd: cache,
		absolute: true,
	})) await unlink(path);
	const second = await bump();
	expect(second.code, second.stdout + second.stderr).toBe(0);
	const version = await runProcess([
		'dotnet',
		'msbuild',
		project,
		'-getProperty:PackageVersion',
		'-nologo',
	], { cwd: root });
	expect(version.code, version.stderr).toBe(0);
	expect(version.stdout.trim()).toBe('1.0.2');
}), integrationTestTimeoutMs);

test.each(['missing', 'unexpected'] as const)('Rejects %s binary packages before compiling a release', issue => withWorkspace(async (root) => {
	const repo = resolve(import.meta.dirname, '../../..');
	const script = 'scripts/compile-cli-target-packages.ts';
	await Bun.write(join(root, script), Bun.file(join(repo, script)));
	cpSync(
		join(repo, 'packages/cli/src/lib/install'),
		join(root, 'packages/cli/src/lib/install'),
		{ recursive: true },
	);
	const dependencies = new Map(Object.entries(packageJson.optionalDependencies));
	const name = issue === 'missing' ? '@package-pal/cli-linux-x64' : '@package-pal/cli-unlisted';
	if (issue === 'missing') dependencies.delete(name);
	else dependencies.set(name, packageJson.optionalDependencies['@package-pal/cli-linux-x64']);
	await Bun.write(join(root, 'packages/cli/package.json'), JSON.stringify({
		...packageJson,
		optionalDependencies: Object.fromEntries(dependencies),
	}));
	const result = await runProcess([process.execPath, script], { cwd: root });
	expect(result.code).not.toBe(0);
	expect(result.stderr).toContain(name);
	expect(readdirSync(root)).not.toContain('dist');
}));

test('The CLI release manifest preserves platform packages as optional dependencies', () => withWorkspace(async (root) => {
	const repo = resolve(import.meta.dirname, '../../..');
	for (const path of [
		'package.json',
		'packages/cli/src/index.ts',
		'packages/cli/tsconfig.lib.json',
		'packages/cli/bin/ppal',
		'packages/util/package.json',
		'packages/core/package.json',
		'packages/adapter-msbuild/package.json',
		'packages/adapter-package-json/package.json',
	]) {
		await Bun.write(join(root, path), Bun.file(join(repo, path)));
	}
	await Bun.write(join(root, 'packages/cli/package.json'), JSON.stringify({
		...packageJson,
		devDependencies: {
			...packageJson.devDependencies,
			'@package-pal/util': 'workspace:' + utilPackage.version,
		},
	}));
	cpSync(
		join(repo, 'packages/cli/src/lib/install'),
		join(root, 'packages/cli/src/lib/install'),
		{ recursive: true },
	);
	const build = await runProcess([
		process.execPath,
		join(repo, 'scripts/build-package.ts'),
		'cli',
	], { cwd: root });
	expect(build.code, build.stderr).toBe(0);
	const manifest = await Bun.file(join(root, 'dist/cli/package.json')).json() as typeof packageJson & { peerDependencies?: unknown };
	expect(manifest.optionalDependencies).toEqual(packageJson.optionalDependencies);
	expect(manifest.dependencies).toEqual(packageJson.dependencies);
	expect(manifest.peerDependencies).toBeUndefined();
	expect(manifest.devDependencies['@package-pal/util']).toBe(utilPackage.version);
	expect(manifest.devDependencies.typescript).toBe(workspacePackage.workspaces.catalog.typescript);
}));

test.skipIf(!node).each([true, false])(
	'Activates only a version-validated binary that can launch offline (valid=%s)',
	async (valid) => {
		if (!node) throw new Error('Expected Node.js for the package installer');
		// Isolate module resolution from optional binaries installed in the checkout.
		const root = mkdtempSync(join(tmpdir(), 'package-pal-install-'));
		if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unexpected fixture path');
		const installed = join(root, 'installed');
		const name = process.platform === 'win32' ? 'ppal.exe' : 'ppal';
		const archiveSource = join(root, 'archive-source');
		const archive = join(root, 'binary.tgz');
		const preload = join(root, 'network-fixture.mjs');
		try {
			mkdirSync(join(installed, 'src/lib'), { recursive: true });
			mkdirSync(join(installed, 'bin'), { recursive: true });
			cpSync(
				resolve(import.meta.dirname, '../src/lib/install'),
				join(installed, 'src/lib/install'),
				{ recursive: true },
			);
			cpSync(resolve(import.meta.dirname, '../bin/ppal'), join(installed, 'bin/ppal'));
			const version = Bun.version;
			await Bun.write(join(installed, 'package.json'), JSON.stringify({
				...packageJson,
				optionalDependencies: Object.fromEntries(Object.keys(packageJson.optionalDependencies).map(name => [name, valid ? version : '0.0.0'])),
			}));
			mkdirSync(join(installed, 'node_modules'), { recursive: true });
			symlinkSync(
				realpathSync(resolve(import.meta.dirname, '../node_modules/tar')),
				join(installed, 'node_modules/tar'),
				process.platform === 'win32' ? 'junction' : 'dir',
			);
			const binaryPath = join(
				archiveSource,
				'package/bin',
				name,
			);
			mkdirSync(join(archiveSource, 'package/bin'), { recursive: true });
			if (process.platform === 'win32') cpSync(process.execPath, binaryPath);
			else
				await Bun.write(binaryPath, `#!/bin/sh\nif [ "$1" = "-v" ]; then echo ${version}; else echo LAUNCHER_OK; fi\n`);
			await c({
				cwd: archiveSource,
				file: archive,
				gzip: true,
			}, ['package/bin/' + name]);
			// Substitute only the HTTPS boundary; extraction, installation, and launching remain real.
			await Bun.write(preload, [
				'import https from "node:https";',
				'import { EventEmitter } from "events";',
				'import { PassThrough } from "stream";',
				'import { readFileSync } from "node:fs";',
				'import { syncBuiltinESMExports } from "node:module";',
				'const body = readFileSync(' + JSON.stringify(archive) + ');',
				'let redirected = false;',
				'https.get = (_url, _options, callback) => {',
				'  if (process.env.FORBID_NETWORK) throw new Error("Launcher attempted an offline download");',
				'  const redirect = !redirected; redirected = true;',
				'  const response = Object.assign(new PassThrough(), { statusCode: redirect ? 302 : 200, headers: redirect ? { location: "/binary.tgz" } : {} });',
				'  callback(response); response.end(redirect ? undefined : body); return new EventEmitter();',
				'};',
				'syncBuiltinESMExports();',
			].join('\n'));
			const run = (args: string[], offline = false) => runProcess([
				node,
				'--import',
				pathToFileURL(preload).href,
				...args,
			], {
				cwd: installed,
				env: { FORBID_NETWORK: offline ? '1' : '' },
			});
			const cachedPath = join(
				installed,
				'bin/source/bin',
				name,
			);
			if (!valid) await Bun.write(cachedPath, 'PREVIOUS_EXECUTABLE');
			const installation = await run([join(installed, 'src/lib/install/install-binary.js')]);
			if (!valid) {
				expect(installation.code).not.toBe(0);
				expect(installation.stderr).toContain('binary version mismatch');
				expect(await Bun.file(cachedPath).text()).toBe('PREVIOUS_EXECUTABLE');
				expect(readdirSync(join(installed, 'bin/source/bin'))).toEqual([name]);
				return;
			}
			expect(installation.code, installation.stderr).toBe(0);
			if (process.platform === 'win32') {
				const launched = await run([
					join(installed, 'bin/ppal'),
					'-e',
					'console.log("LAUNCHER_OK")',
				], true);
				expect(launched.code, launched.stderr).toBe(0);
				expect(launched.stdout.trim()).toBe('LAUNCHER_OK');
			} else {
				const launched = await runProcess([join(installed, 'bin/ppal')], { cwd: installed });
				expect(launched.code, launched.stderr).toBe(0);
				expect(launched.stdout.trim()).toBe('LAUNCHER_OK');
			}
		} finally {
			rmSync(root, {
				recursive: true,
				force: true,
			});
		}
	},
	integrationTestTimeoutMs,
);
