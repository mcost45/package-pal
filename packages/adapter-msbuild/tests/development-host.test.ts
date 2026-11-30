import {
	cp,
	mkdir,
	unlink,
} from 'node:fs/promises';
import {
	dirname,
	join,
	relative,
	sep,
} from 'node:path';
import { $ } from 'bun';
import {
	expect,
	test,
} from 'bun:test';
import {
	createWorkspace,
	removeWorkspace,
	sdkTestTimeoutMs,
} from './fixtures.ts';

test('A source checkout builds its missing helper and reports changed C# before serving a workspace', async () => {
	const root = createWorkspace();
	try {
		const source = join(import.meta.dirname, '../src');
		const checkout = join(root, 'checkout/src');
		await cp(source, checkout, {
			recursive: true,
			filter: path => !relative(source, path).split(sep)
				.some(part => part === 'bin' || part === 'obj'),
		});
		const workspace = join(root, 'consumer');
		await mkdir(workspace);
		await Bun.write(join(workspace, 'Library.csproj'), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>
			<Version>$([System.Environment]::GetEnvironmentVariable('PackagePalDevProbeVersion'))</Version>
		</PropertyGroup></Project>`);
		const entry = join(dirname(checkout), 'scan.ts');
		await Bun.write(entry, `import { MsbuildAdapter } from './src/index.ts';
			for await (const pkg of new MsbuildAdapter().scanPackages(['Library.csproj'])) console.log(pkg.version);`);
		const scan = () => $`${process.execPath} ${entry}`.cwd(workspace).env({
			...process.env,
			XDG_CACHE_HOME: join(root, 'cache'),
		})
			.quiet()
			.nothrow();
		const input = join(checkout, 'lib/host/DevelopmentProbe.cs');
		const helperSource = (version: string) => `using System;
			using System.Runtime.CompilerServices;
			internal static class DevelopmentProbe {
				[ModuleInitializer] internal static void Initialize() =>
					Environment.SetEnvironmentVariable("PackagePalDevProbeVersion", "${version}");
			}`;
		await Bun.write(input, helperSource('2.3.4'));
		const cold = await scan();
		expect(cold.exitCode, cold.stderr.toString()).toBe(0);
		expect(cold.stdout.toString().trim()).toBe('2.3.4');
		const sdkPin = join(dirname(checkout), 'global.json');
		await Bun.write(sdkPin, JSON.stringify({ sdk: {
			version: '99.0.100',
			rollForward: 'disable',
		} }));
		const warm = await scan();
		expect(warm.exitCode, warm.stderr.toString()).toBe(0);
		await unlink(sdkPin);
		await Bun.write(input, '#error Changed helper did not compile');
		const changed = await scan();
		expect(changed.exitCode).not.toBe(0);
		expect(changed.stderr.toString()).toContain('Changed helper did not compile');
		await Bun.write(input, helperSource('2.3.5'));
		const fixed = await scan();
		expect(fixed.exitCode, fixed.stderr.toString()).toBe(0);
		expect(fixed.stdout.toString().trim()).toBe('2.3.5');
	} finally {
		removeWorkspace(root);
	}
}, sdkTestTimeoutMs);
