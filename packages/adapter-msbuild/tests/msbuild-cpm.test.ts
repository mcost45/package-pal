import { join } from 'node:path';
import {
	expect,
	test,
} from 'bun:test';
import {
	withProject,
	sdkTestTimeoutMs,
	scanProject,
} from './fixtures.ts';

test.concurrent.each(['PackageVersion', 'GlobalPackageReference'])('Updates each active %s declaration while preserving project and package identities', declaration => withProject(async (root, adapter) => {
	const central = join(root, 'Directory.Packages.props');
	await Bun.write(central, `<Project><PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup>
	<ItemGroup><PackageVersion Include="Library" Version="8.0.0"/>
	<${declaration} Include="Dep" Version="[1.0.0]" Condition="'$(TargetFramework)' == 'net8.0'"/>
	<${declaration} Include="Dep" Version="2.0.0" Condition="'$(TargetFramework)' == 'net9.0'"/></ItemGroup></Project>`);
	const reference = declaration === 'PackageVersion' ? '<ItemGroup><PackageReference Include="Dep"/></ItemGroup>' : '';
	const raw = `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFrameworks>net8.0;net9.0</TargetFrameworks></PropertyGroup>${reference}</Project>`;
	await Bun.write(join(root, 'Library.csproj'), raw);
	const pkg = await scanProject(adapter, root);
	expect(pkg.version).toBe('1.0.0');
	await adapter.bumpDependencyVersion(
		pkg,
		'dep',
		'3.0.0',
		false,
	);
	for (const [framework, version] of [['net8.0', '[3.0.0]'], ['net9.0', '3.0.0']] as const) {
		const result = await Bun.$`dotnet msbuild ${pkg.path} -p:TargetFramework=${framework} -getItem:PackageVersion -nologo`.quiet().json() as {
			Items: { PackageVersion: {
				Identity: string;
				Version: string;
			}[]; };
		};
		const versions = Object.fromEntries(result.Items.PackageVersion.map(item => [item.Identity, item.Version]));
		expect(versions).toMatchObject({
			Dep: version,
			Library: '8.0.0',
		});
	}
	expect(await Bun.file(pkg.path).text()).toBe(raw);
}), sdkTestTimeoutMs);

test.concurrent.each([
	{
		centralManagement: true,
		reference: 'VersionOverride="2.0.0"',
	},
	{
		centralManagement: false,
		reference: 'Version="1.0.0" VersionOverride="2.0.0"',
	},
	{
		centralManagement: false,
		reference: '',
	},
])('Pins the dependency selected by NuGet (central=$centralManagement, reference=$reference)', ({
	centralManagement,
	reference,
}) => withProject(async (root, adapter) => {
	const central = `<Project><PropertyGroup><ManagePackageVersionsCentrally>${String(centralManagement)}</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup><PackageVersion Include="Dep" Version="1.0.0"/></ItemGroup></Project>`;
	await Bun.write(join(root, 'Directory.Packages.props'), central);
	await Bun.write(join(root, 'Library.csproj'), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="Dep" ${reference}/></ItemGroup></Project>`);
	const pkg = await scanProject(adapter, root);
	await adapter.bumpDependencyVersion(
		pkg,
		'Dep',
		'2.1.0',
		true,
	);
	const config = join(root, 'NuGet.Config');
	const output = join(root, 'graph.json');
	await Bun.write(config, '<configuration><packageSources><clear/></packageSources></configuration>');
	await Bun.$`dotnet msbuild ${pkg.path} -nologo -t:GenerateRestoreGraphFile -p:RestoreConfigFile=${config} -p:RestoreGraphOutputPath=${output}`.cwd(root).quiet();
	const graph = await Bun.file(output).json() as { projects: Record<string, { frameworks: { 'net8.0': { dependencies: { Dep: {
		version?: string;
		versionOverride?: string;
	}; }; }; }; }>; };
	const dep = Object.values(graph.projects)[0]?.frameworks['net8.0'].dependencies.Dep;
	expect(centralManagement ? dep?.versionOverride : dep?.version).toBe('[2.1.0, 2.1.0]');
	if (reference.startsWith('Version=')) expect(await Bun.file(pkg.path).text()).toMatch(/Version="1\.0\.0"|VersionOverride="2\.0\.0"/);
	expect(await Bun.file(join(root, 'Directory.Packages.props')).text()).toBe(central);
}), sdkTestTimeoutMs);

test.concurrent.each([
	{
		range: '[1.0,2.0)',
		pinned: 'Version="[1.2.0]"',
	},
	{
		range: '[$(Bounds)]',
		pinned: '<Bounds>1.2.0</Bounds>',
	},
	{
		range: '[$(Lower),2.0)',
		pinned: null,
	},
])('Preserves the evaluated inline interval $range when central management is disabled', ({
	range,
	pinned,
}) => withProject(async (root, adapter) => {
	const central = '<Project><ItemGroup><PackageVersion Include="Dep" Version="9.0.0"/></ItemGroup></Project>';
	await Bun.write(join(root, 'Directory.Packages.props'), central);
	const original = `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><Bounds>1.0,2.0</Bounds><Lower>1.0</Lower></PropertyGroup><ItemGroup><PackageReference Include="Dep" Version="${range}"/></ItemGroup></Project>`;
	await Bun.write(join(root, 'Library.csproj'), original);
	const pkg = await scanProject(adapter, root);
	expect(await adapter.bumpDependencyVersion(
		pkg,
		'Dep',
		'1.2.0',
		false,
	)).toBe(false);
	expect(await Bun.file(pkg.path).text()).toBe(original);
	const pin = adapter.bumpDependencyVersion(
		pkg,
		'Dep',
		'1.2.0',
		true,
	);
	if (pinned === null) {
		expect(await pin.catch((error: unknown) => String(error))).toContain('no single writable workspace declaration');
		expect(await Bun.file(pkg.path).text()).toBe(original);
	} else {
		expect(await pin).toBe(true);
		expect(await Bun.file(pkg.path).text()).toContain(pinned);
	}
	expect(await Bun.file(join(root, 'Directory.Packages.props')).text()).toBe(central);
}), sdkTestTimeoutMs);
