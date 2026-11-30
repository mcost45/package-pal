import { mkdirSync } from 'fs';
import {
	join,
	resolve,
} from 'path';
import {
	$,
	semver,
} from 'bun';
import {
	describe,
	test,
	expect,
	beforeEach,
	afterEach,
} from 'bun:test';
import {
	createWorkspace,
	sdkTestTimeoutMs,
	removeWorkspace,
} from './fixtures.ts';
import { MsbuildAdapter } from '@package-pal/adapter-msbuild';

const sdkVersion = (await $`dotnet --version`.cwd(import.meta.dirname).quiet()
	.text()).trim();

describe('Solution package discovery', () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = createWorkspace();
		mkdirSync(join(tempDir, 'src/MyLib'), { recursive: true });
		mkdirSync(join(tempDir, 'src/OtherLib'), { recursive: true });

		const slnContent = `
Microsoft Visual Studio Solution File, Format Version 12.00
# Visual Studio Version 17
Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "MyLib", "src\\MyLib\\MyLib.csproj", "{B30AF747-C6A7-463F-A491-03EF1A031F1C}"
EndProject
Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "OtherLib", "src\\OtherLib\\OtherLib.csproj", "{C40AF747-C6A7-463F-A491-03EF1A031F1D}"
EndProject
Global
	GlobalSection(SolutionConfigurationPlatforms) = preSolution
		Debug|Any CPU = Debug|Any CPU
		Release|Any CPU = Release|Any CPU
	EndGlobalSection
	GlobalSection(ProjectConfigurationPlatforms) = postSolution
		{B30AF747-C6A7-463F-A491-03EF1A031F1C}.Debug|Any CPU.ActiveCfg = Debug|Any CPU
		{B30AF747-C6A7-463F-A491-03EF1A031F1C}.Debug|Any CPU.Build.0 = Debug|Any CPU
		{B30AF747-C6A7-463F-A491-03EF1A031F1C}.Release|Any CPU.ActiveCfg = Packaging|x64
		{B30AF747-C6A7-463F-A491-03EF1A031F1C}.Release|Any CPU.Build.0 = Packaging|x64
		{C40AF747-C6A7-463F-A491-03EF1A031F1D}.Release|Any CPU.ActiveCfg = Release|Any CPU
		{C40AF747-C6A7-463F-A491-03EF1A031F1D}.Release|Any CPU.Build.0 = Release|Any CPU
		{C40AF747-C6A7-463F-A491-03EF1A031F1D}.Debug|Any CPU.ActiveCfg = Debug|Any CPU
	EndGlobalSection
EndGlobal
		`;

		const slnxContent = `
<Solution>
    <Folder Name="/MyFolder/">
        <Project Path="src/MyLib/MyLib.csproj"/>
        <Project Path="src/OtherLib/OtherLib.csproj"/>
    </Folder>
</Solution>
		`;

		const myLibContent = `
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <PackageId>MyLibPackage</PackageId>
  </PropertyGroup>
  <Import Condition="'$(BuildingSolutionFile)' == 'true'" Project="$(SolutionDir)$(SolutionName).props"/>
  <ItemGroup><ProjectReference Include="../OtherLib/${process.platform === 'win32' ? 'otherlib.csproj' : 'OtherLib.csproj'}"/></ItemGroup>
</Project>
		`;

		const otherLibContent = `
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <AssemblyName>OtherLibAssembly</AssemblyName>
  </PropertyGroup>
</Project>
		`;

		await Bun.write(join(tempDir, 'MySolution.sln'), slnContent);
		await Bun.write(join(tempDir, 'MySolution.slnx'), slnxContent);
		await Bun.write(join(tempDir, 'MySolution.props'), `<Project><PropertyGroup Condition="'$(Configuration)|$(Platform)' == 'Packaging|x64'"><Version>1.2.3</Version></PropertyGroup></Project>`);
		await Bun.write(join(tempDir, 'src/MyLib/MyLib.csproj'), myLibContent);
		await Bun.write(join(tempDir, 'src/OtherLib/OtherLib.csproj'), otherLibContent);
	});

	afterEach(() => {
		removeWorkspace(tempDir);
	});

	for (const extension of ['sln', 'slnx']) {
		test.skipIf(extension === 'slnx' && semver.order(sdkVersion, '9.0.200') < 0)(`Resolves relative project paths in a .${extension} solution`, async () => {
			const packages = await Array.fromAsync(new MsbuildAdapter().scanPackages(
				[`MySolution.${extension}`],
				undefined,
				tempDir,
			));
			expect(packages.map(pkg => resolve(pkg.path)).sort()).toEqual([
				join(tempDir, 'src/MyLib/MyLib.csproj'),
				join(tempDir, 'src/OtherLib/OtherLib.csproj'),
			]);
		}, sdkTestTimeoutMs);
	}

	test('Reads and bumps the version supplied by the mapped solution configuration', async () => {
		await Bun.write(join(tempDir, 'Directory.Build.rsp'), '-p:Configuration=Staging');
		const adapter = new MsbuildAdapter();
		const packages = await Array.fromAsync(adapter.scanPackages(
			['MySolution.sln'],
			undefined,
			tempDir,
		));
		expect(packages.map(pkg => ({
			name: pkg.name,
			version: pkg.version,
		}))).toEqual([{
			name: 'MyLibPackage',
			version: '1.2.3',
		}, {
			name: 'OtherLibAssembly',
			version: '1.0.0',
		}]);
		expect(packages[0]?.localDependencies).toContain('OtherLibAssembly');
		const [pkg] = packages;
		if (!pkg) throw new Error('Expected MyLibPackage');
		await adapter.bumpOwnVersion(pkg, '1.3.0');
		expect(await Bun.file(join(tempDir, 'MySolution.props')).text()).toContain('<Version>1.3.0</Version>');
	}, sdkTestTimeoutMs);

	test('Reports the invalid solution configuration selected by a response file', async () => {
		await Bun.write(join(tempDir, 'Directory.Build.props'), '<Project><PropertyGroup><PackRelease>false</PackRelease></PropertyGroup></Project>');
		await Bun.write(join(tempDir, 'Directory.Build.rsp'), '-p:Configuration=Staging');
		const result = await Array.fromAsync(new MsbuildAdapter().scanPackages(
			['MySolution.sln'],
			undefined,
			tempDir,
		)).catch((error: unknown) => String(error));
		expect(result).toContain('Staging|Any CPU');
	}, sdkTestTimeoutMs);

	test('A solution selects its enabled projects and a separate project input can include an excluded project', async () => {
		await Bun.write(join(tempDir, 'Directory.Build.props'), '<Project><PropertyGroup><PackRelease>false</PackRelease></PropertyGroup></Project>');
		await Bun.write(join(tempDir, 'Directory.Build.rsp'), '-p:Configuration=Debug');
		const scan = async (patterns: string[]) => (await Array.fromAsync(new MsbuildAdapter().scanPackages(
			patterns,
			undefined,
			tempDir,
		))).map(pkg => pkg.name).sort();
		expect(await scan(['MySolution.sln'])).toEqual(['MyLibPackage']);
		expect(await scan(['MySolution.sln', 'src/OtherLib/OtherLib.csproj'])).toEqual(['MyLibPackage', 'OtherLibAssembly']);
	}, sdkTestTimeoutMs);

	test.each([false, true])('Rejects a bump that enables an additional solution project (initially empty=%s)', async (empty) => {
		const props = join(tempDir, 'Directory.Build.props');
		const original = `<Project><PropertyGroup><LibVersion>1.0.0</LibVersion><PackRelease>false</PackRelease>
			<PackRelease Condition="'$(LibVersion)' != '1.0.0'">true</PackRelease></PropertyGroup></Project>`;
		await Bun.write(props, original);
		await Bun.write(join(tempDir, 'src/MyLib/MyLib.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><Version>$(LibVersion)</Version></PropertyGroup></Project>');
		const adapter = new MsbuildAdapter();
		const solution = join(tempDir, 'MySolution.sln');
		if (empty) await Bun.write(solution, (await Bun.file(solution).text()).replace(/^.*\.Debug\|Any CPU\.Build\.0.*$/m, ''));
		const packages = await Array.fromAsync(adapter.scanPackages(
			['MySolution.sln', 'src/MyLib/MyLib.csproj'],
			undefined,
			tempDir,
		));
		expect(packages.map(pkg => pkg.name)).toEqual(['MyLib']);
		const [pkg] = packages;
		if (!pkg) throw new Error('Expected MyLib');
		const error = await adapter.validateBumpPlan([{
			...pkg,
			type: 'patch',
			isSourcePackage: true,
			previousVersion: '1.0.0',
			version: '1.0.1',
		}], packages).catch((cause: unknown) => String(cause));
		expect(error).toContain('MySolution.sln');
		expect(error).toMatch(empty ? /(?:MyLib|OtherLib)\.csproj/ : /OtherLib\.csproj/);
		expect(await Bun.file(props).text()).toBe(original);
	}, sdkTestTimeoutMs);

	test('Carries enabled solution-only prerequisites into the workspace graph', async () => {
		const solution = join(tempDir, 'MySolution.sln');
		const guid = '{C40AF747-C6A7-463F-A491-03EF1A031F1D}';
		await Bun.write(solution, (await Bun.file(solution).text()).replace('EndProject', `ProjectSection(ProjectDependencies) = postProject
			${guid} = ${guid}
		EndProjectSection
EndProject`));
		await Bun.write(join(tempDir, 'src/MyLib/MyLib.csproj'), '<Project Sdk="Microsoft.NET.Sdk"/>');
		await Bun.write(join(tempDir, 'Directory.Build.props'), '<Project><PropertyGroup><PackRelease>false</PackRelease></PropertyGroup></Project>');
		const prerequisites = async (configuration: string) => {
			await Bun.write(join(tempDir, 'Directory.Build.rsp'), '-p:Configuration=' + configuration);
			const packages = await Array.fromAsync(new MsbuildAdapter().scanPackages(
				['MySolution.sln', 'src/OtherLib/OtherLib.csproj'],
				undefined,
				tempDir,
			));
			return packages.find(pkg => pkg.name === 'MyLib')?.localDependencies;
		};
		expect(await prerequisites('Release')).toEqual(['OtherLibAssembly']);
		expect(await prerequisites('Debug')).toEqual([]);
	}, sdkTestTimeoutMs);

	test.each([
		{
			pattern: 'src/MyLib/MyLib.csproj',
			dependency: 'Referenced.Package',
			count: 1,
		},
		{
			pattern: '**/*.csproj',
			dependency: 'Development.Package',
			count: 3,
		},
	])('Resolves a flavored project reference to $dependency when scanning $pattern', async ({
		pattern,
		dependency,
		count,
	}) => {
		const consumerPath = join(tempDir, 'src/MyLib/MyLib.csproj');
		const dependencyPath = join(tempDir, 'src/OtherLib/OtherLib.csproj');

		await Bun.write(consumerPath, `
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <PackageId>Consumer.Package</PackageId>
    <Version>1.2.3</Version>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="../OtherLib/OtherLib.csproj" AdditionalProperties="Flavor=Shipping" />
  </ItemGroup>
</Project>
		`);

		await Bun.write(dependencyPath, `
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <PackageId>Development.Package</PackageId>
    <PackageId Condition="'$(Flavor)' == 'Shipping'">Referenced.Package</PackageId>
    <Version>4.5.6</Version>
  </PropertyGroup>
</Project>
		`);

		await Bun.write(join(tempDir, 'Unrelated.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><PackageId>Referenced.Package</PackageId></PropertyGroup></Project>');
		const packages = await Array.fromAsync(new MsbuildAdapter().scanPackages(
			[pattern],
			undefined,
			tempDir,
		));

		expect(packages).toHaveLength(count);
		expect(packages.find(pkg => pkg.name === 'Consumer.Package')?.localDependencies).toEqual([dependency]);
	}, sdkTestTimeoutMs);
});
