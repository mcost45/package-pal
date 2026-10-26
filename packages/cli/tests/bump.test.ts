import { join } from 'path';
import {
	afterEach, beforeEach, expect, test,
} from 'bun:test';
import {
	createWorkspace, removeWorkspace, runCli, startCli, writePackage,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

let root: string;
beforeEach(async () => {
	root = createWorkspace();
	await Bun.write(join(root, 'ppal.config.ts'),
		'export default { adapter: "package-json", packages: "*", logLevel: "silent" };');
	await writePackage(
		root, 'App', '1.0.0', { Lib: '*' },
	);
	await writePackage(root, 'Lib');
	await writePackage(root, 'Zed');
});
afterEach(() => removeWorkspace(root));

test.each([{
	cascade: 'minor',
	code: 1,
}, {
	cascade: 'patch',
	code: 0,
}])(
	'Only accepts compatible shared MSBuild versions with --cascade=$cascade', async ({
		cascade, code,
	}) => {
		await Bun.write(join(root, 'ppal.config.ts'),
			'export default { adapter: "msbuild", packages: "**/*.csproj", logLevel: "silent" };');
		const propsPath = join(root, 'Directory.Build.props');
		const props = '<Project><PropertyGroup><SharedVersion>1.0.0</SharedVersion></PropertyGroup></Project>';
		const appPath = join(root, 'App/App.csproj');
		const app = '<Project><PropertyGroup><Version>$(SharedVersion)</Version></PropertyGroup><ItemGroup><PackageReference Include="Lib" Version="[1.0.0]"/></ItemGroup></Project>';
		await Bun.write(propsPath, props);
		await Bun.write(appPath, app);
		await Bun.write(join(root, 'Lib/Lib.csproj'),
			'<Project><PropertyGroup><Version>$(SharedVersion)</Version></PropertyGroup></Project>');
		const result = await runCli(root, [
			'bump',
			'Lib',
			'patch',
			'--cascade',
			cascade,
			'--exact',
			'--json',
		]);
		expect(result.code).toBe(code);
		if (code) {
			const { error } = JSON.parse(result.stdout) as { error: string };
			expect(error).toContain('SharedVersion');
			expect(error).toContain('Lib');
			expect(error).toContain('App');
			expect(await Bun.file(propsPath).text()).toBe(props);
			expect(await Bun.file(appPath).text()).toBe(app);
		} else {
			expect(JSON.parse(result.stdout) as unknown).toMatchObject({ data: { packages: [{
				name: 'Lib',
				version: '1.0.1',
			}, {
				name: 'App',
				version: '1.0.1',
			}] } });
			const listed = await runCli(root, ['list', '--json']);
			expect(listed.code).toBe(0);
			expect(JSON.parse(listed.stdout) as unknown).toMatchObject({ data: { packages: [{
				name: 'Lib',
				version: '1.0.1',
			}, {
				name: 'App',
				version: '1.0.1',
			}] } });
			expect(await Bun.file(appPath).text()).toContain('Version="[1.0.1]"');
		}
	}, integrationTestTimeoutMs,
);

test.each([{
	searchable: false,
	expected: [
		'App',
		'Lib',
		'Zed',
	],
}, {
	searchable: true,
	expected: [
		'App',
		'Extra',
		'Lib',
		'Zed',
	],
}])(
	'Lists bump choices alphabetically when searchable=$searchable', async ({
		searchable, expected,
	}) => {
		if (searchable) await writePackage(root, 'Extra');
		const cli = startCli(root, ['bump']);
		try {
			await cli.waitFor(/Select a package/);
			await cli.waitFor(/Zed/);
			expect(cli.output.match(/\b(?:App|Extra|Lib|Zed)\b/g)).toEqual([...expected]);
		} finally {
			await cli.stop();
		}
	}, integrationTestTimeoutMs,
);
