import {
	cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync,
} from 'fs';
import { tmpdir } from 'os';
import {
	join, resolve, sep,
} from 'path';
import { pathToFileURL } from 'url';
import {
	expect, test,
} from 'bun:test';
import { c } from 'tar';
import packageJson from '../package.json';
import {
	integrationTestTimeoutMs, runProcess,
} from './process.ts';

const node = Bun.which('node');

test.skipIf(!node)(
	'Installs a missing binary that the public launcher can run offline', async () => {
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
				resolve(import.meta.dirname, '../src/lib/install'), join(installed, 'src/lib/install'), { recursive: true },
			);
			cpSync(resolve(import.meta.dirname, '../bin/ppal'), join(installed, 'bin/ppal'));
			await Bun.write(join(installed, 'package.json'), JSON.stringify(packageJson));
			mkdirSync(join(installed, 'node_modules'), { recursive: true });
			symlinkSync(
				realpathSync(resolve(import.meta.dirname, '../node_modules/tar')), join(installed, 'node_modules/tar'), process.platform === 'win32' ? 'junction' : 'dir',
			);
			const binaryPath = join(
				archiveSource, 'package/bin', name,
			);
			mkdirSync(join(archiveSource, 'package/bin'), { recursive: true });
			if (process.platform === 'win32')
				cpSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/cmd.exe'), binaryPath);
			else await Bun.write(binaryPath, '#!/bin/sh\necho LAUNCHER_OK\n');
			await c({
				cwd: archiveSource,
				file: archive,
				gzip: true,
			},
			['package/bin/' + name]);
			// Substitute only the HTTPS boundary; extraction, installation, and launching remain real.
			await Bun.write(preload,
				[
					'import https from "node:https";',
					'import { EventEmitter } from "events";',
					'import { PassThrough } from "stream";',
					'import { readFileSync } from "node:fs";',
					'import { syncBuiltinESMExports } from "node:module";',
					'const body = readFileSync(' + JSON.stringify(archive) + ');',
					'https.get = (_url, callback) => {',
					'  if (process.env.FORBID_NETWORK) throw new Error("Launcher attempted an offline download");',
					'  const response = Object.assign(new PassThrough(), { statusCode: 200 });',
					'  callback(response); response.end(body); return new EventEmitter();',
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
			const installation = await run([join(installed, 'src/lib/install/install-binary.js')]);
			expect(installation.code, installation.stderr).toBe(0);
			if (process.platform === 'win32') {
				const launched = await run([
					join(installed, 'bin/ppal'),
					'/d',
					'/c',
					'echo',
					'LAUNCHER_OK',
				],
				true);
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
	}, integrationTestTimeoutMs,
);
