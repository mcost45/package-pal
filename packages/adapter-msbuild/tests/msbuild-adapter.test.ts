import { join } from 'node:path';
import { noOp } from '@package-pal/util';
import {
	expect,
	test,
} from 'bun:test';
import {
	withProject,
	sdkTestTimeoutMs,
	scanProject,
} from './fixtures.ts';

test.concurrent('Discovers active references across target frameworks, including imports, updates and removals', () => withProject(async (root, adapter) => {
	await Bun.write(join(root, 'Refs.props'), '<Project><ItemGroup><PackageReference Include="Common" Version="1.0"/><PackageReference Include="Removed"/></ItemGroup></Project>');
	await Bun.write(join(root, 'Library.csproj'), `<Project Sdk="Microsoft.NET.Sdk">
		<PropertyGroup><TargetFrameworks>net8.0;net9.0</TargetFrameworks><AssemblyName>My.Assembly</AssemblyName><PackageId>My.Package</PackageId><Version>2.0.0</Version><PackageVersion>3.0.0</PackageVersion></PropertyGroup>
		<PropertyGroup Condition="'$(TargetFramework)' != ''"><PackageId>Inner.Build</PackageId><PackageVersion>7.0.0</PackageVersion></PropertyGroup>
		<Import Project="Refs.props"/>
		<ItemGroup><PackageReference Update="Unmatched" Version="1.0"/><PackageReference Remove="Removed"/>
		<PackageReference Include="Eight" Condition="'$(TargetFramework)' == 'net8.0'"/>
		<PackageReference Include="Nine" Condition="'$(TargetFramework)' == 'net9.0'"/>
		<PackageReference Include="Other" Condition="'$(Configuration)' == 'Debug'"/></ItemGroup></Project>`);
	const pkg = await scanProject(adapter, root);
	expect(pkg.name).toBe('My.Package');
	expect(pkg.version).toBe('3.0.0');
	expect(pkg.localDependencies?.toSorted()).toEqual([
		'Common',
		'Eight',
		'Nine',
	]);
	await adapter.bumpOwnVersion(pkg, '3.1.0');
	expect((await scanProject(adapter, root)).version).toBe('3.1.0');
	expect(await Bun.file(pkg.path).text()).toContain('<Version>2.0.0</Version>');
	expect(await Bun.file(pkg.path).text()).toContain('<PackageVersion>7.0.0</PackageVersion>');
}), sdkTestTimeoutMs);

test.concurrent('Leaves dependencies for inactive frameworks untouched in a single-target build', () => withProject(async (root, adapter) => {
	await Bun.write(join(root, 'Directory.Build.props'), '<Project><PropertyGroup><TargetFrameworks>net8.0;net9.0</TargetFrameworks></PropertyGroup></Project>');
	const raw = `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>
		<ItemGroup Condition="'$(TargetFramework)' == 'net8.0'"><PackageReference Include="Eight" Version="1.0.0"/></ItemGroup></Project>`;
	await Bun.write(join(root, 'Library.csproj'), raw);
	const pkg = await scanProject(adapter, root);
	expect(pkg.localDependencies).not.toContain('Eight');
	expect(await adapter.bumpDependencyVersion(
		pkg,
		'Eight',
		'2.0.0',
		true,
	)).toBe(false);
	expect(await Bun.file(pkg.path).text()).toBe(raw);
}), sdkTestTimeoutMs);

test.concurrent.each(['1.1.0-beta.1', '1.2.0'])('Bumps an SDK prefix/suffix version to %s', version => withProject(async (root, adapter) => {
	await Bun.write(join(root, 'Library.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><VersionPrefix>1.0.0</VersionPrefix><VersionSuffix>alpha</VersionSuffix></PropertyGroup></Project>');
	const pkg = await scanProject(adapter, root);
	expect(pkg.version).toBe('1.0.0-alpha');
	await adapter.bumpOwnVersion(pkg, version);
	expect((await scanProject(adapter, root)).version).toBe(version);
	expect(await Bun.file(pkg.path).text()).toContain('<VersionPrefix>' + version.replace(/-.*/, '') + '</VersionPrefix>');
}), sdkTestTimeoutMs);

test.concurrent('Adds a project-owned version when only the SDK default is active', () => withProject(async (root, adapter) => {
	await Bun.write(join(root, 'Library.csproj'), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><PackRelease>false</PackRelease></PropertyGroup><PropertyGroup Condition="'$(Configuration)'=='Release'"><Version>9.0.0</Version></PropertyGroup></Project>`);
	const pkg = await scanProject(adapter, root);
	expect(pkg.version).toBe('1.0.0');
	await adapter.bumpOwnVersion(pkg, '1.0.1');
	await adapter.bumpOwnVersion(pkg, '1.0.1');
	expect((await scanProject(adapter, root)).version).toBe('1.0.1');
	const release = await Bun.$`dotnet msbuild ${pkg.path} -p:Configuration=Release -getProperty:Version -nologo`.quiet().text();
	expect(release.trim()).toBe('9.0.0');
}), sdkTestTimeoutMs);

test.concurrent('Bumps the version delivered by the default SDK pack configuration', () => withProject(async (root, adapter) => {
	await Bun.write(join(root, 'Directory.Build.rsp'), '-p:Configuration=Debug');
	await Bun.write(join(root, 'Library.csproj'), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Version>1.0.0</Version>
		<Version Condition="'$(Configuration)' == 'Release'">3.0.0</Version></PropertyGroup></Project>`);
	const pkg = await scanProject(adapter, root);
	expect(pkg.version).toBe('3.0.0');
	await adapter.bumpOwnVersion(pkg, '3.0.1');
	const release = await Bun.$`dotnet msbuild ${pkg.path} -p:Configuration=Release -getProperty:PackageVersion -nologo`.quiet().text();
	expect(release.trim()).toBe('3.0.1');
}), sdkTestTimeoutMs);

test.concurrent('Uses the project response file for discovery and version edits', () => withProject(async (root, adapter) => {
	await Bun.write(join(root, 'src/Directory.Build.rsp'), '@"%MSBuildThisFileDirectory%ship options.rsp" -bl:pack.binlog');
	await Bun.write(join(root, 'src/ship options.rsp'), '-property:Flavor="Ship Build";Channel=Stable;Configuration=Shipping');
	const path = 'src/Library.csproj';
	await Bun.write(join(root, path), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>
		<PackRelease>false</PackRelease><Version>1.0.0</Version><Version Condition="'$(Flavor)|$(Channel)|$(Configuration)' == 'Ship Build|Stable|Shipping'">4.0.0</Version>
	</PropertyGroup></Project>`);
	const pkg = await scanProject(
		adapter,
		root,
		path,
	);
	expect(pkg.version).toBe('4.0.0');
	await adapter.bumpOwnVersion(pkg, '4.0.1');
	expect(await Bun.file(join(root, 'pack.binlog')).exists()).toBe(false);
	const evaluated = await Bun.$`dotnet msbuild ${pkg.path} -getProperty:Version -nologo`.cwd(root).quiet()
		.text();
	expect(evaluated.trim()).toBe('4.0.1');
}), sdkTestTimeoutMs);

test.concurrent('Uses MSBuild diagnostics for a missing import', () => withProject(async (root, adapter) => {
	await Bun.write(join(root, 'Library.csproj'), '<Project><Import Project="missing.props"/></Project>');
	expect(await scanProject(adapter, root).catch((error: unknown) => String(error))).toContain('missing.props');
}), sdkTestTimeoutMs);

test.concurrent('A pending bump respects a new version assignment in an imported target', () => withProject(async (root, adapter) => {
	const policy = join(root, 'Policy.targets');
	const project = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><Version>1.0.0</Version></PropertyGroup><Import Project="Policy.targets"/></Project>';
	await Bun.write(join(root, 'Library.csproj'), project);
	await Bun.write(policy, '<Project/>');
	const pkg = await scanProject(adapter, root);
	const bump = {
		...pkg,
		version: '1.0.1',
		previousVersion: '1.0.0',
		type: 'patch' as const,
		isSourcePackage: true,
	};
	const writes = [{
		data: pkg,
		version: bump.version,
	}];
	const [commit] = await adapter.prepareBumpStages(
		[bump],
		[pkg],
		[writes],
		false,
	);
	if (!commit) throw new Error('Expected a pending bump');
	await Bun.write(policy, '<Project><PropertyGroup><PackageVersion>9.0.0</PackageVersion></PropertyGroup></Project>');
	expect(await commit(console, noOp).catch((error: unknown) => String(error))).toMatch(/Library.*changed since the scan|Library.*9\.0\.0/i);
	expect(await Bun.file(pkg.path).text()).toBe(project);
}), sdkTestTimeoutMs);

test.concurrent('Discovers build-only and output references and skips fully disabled projects', () => withProject(async (root, adapter) => {
	for (const name of [
		'Disabled',
		'BuildOnly',
		'OutputOnly',
	]) await Bun.write(join(root, name + '.csproj'), '<Project Sdk="Microsoft.NET.Sdk"/>');
	await Bun.write(join(root, 'Library.csproj'), `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>
		<ProjectReference Include="Disabled.csproj" BuildReference="False" ReferenceOutputAssembly="false"/>
		<ProjectReference Include="BuildOnly.csproj" ReferenceOutputAssembly="false"/>
		<ProjectReference Include="OutputOnly.csproj" BuildReference="false"/>
	</ItemGroup></Project>`);
	expect((await scanProject(adapter, root)).localDependencies?.toSorted()).toEqual(['BuildOnly', 'OutputOnly']);
}), sdkTestTimeoutMs);

test.concurrent.each([false, true])('Honors ErrorOnMissingProjectReference=%s during discovery', strict => withProject(async (root, adapter) => {
	await Bun.write(join(root, 'Library.csproj'), `<Project Sdk="Microsoft.NET.Sdk">
		<PropertyGroup><ErrorOnMissingProjectReference>${String(strict)}</ErrorOnMissingProjectReference></PropertyGroup>
		<ItemGroup><ProjectReference Include="Missing.csproj"/><PackageReference Include="Available" Version="1.0"/></ItemGroup>
	</Project>`);
	const warnings: string[] = [];
	const scan = Array.fromAsync(adapter.scanPackages(
		['Library.csproj'],
		{
			...console,
			debug: noOp,
			warn: message => warnings.push(String(message)),
		},
		root,
	));
	if (strict) {
		expect(await scan.catch((error: unknown) => String(error))).toMatch(/MSB9008.*Missing\.csproj/);
	} else {
		expect((await scan)[0]?.localDependencies).toEqual(['Available']);
		expect(warnings.join('\n')).toMatch(/MSB9008.*Missing\.csproj/);
	}
}), sdkTestTimeoutMs);

test.concurrent('Keeps concurrent project edits and reports unchanged references', () => withProject(async (root, adapter) => {
	await Bun.write(join(root, 'Library.csproj'), '<Project><PropertyGroup><Version>1.0.0</Version></PropertyGroup><ItemGroup><PackageReference Include="First" Version="1.0.0"/><PackageReference Include="Second"><Version>2.0.0</Version></PackageReference></ItemGroup></Project>');
	const pkg = await scanProject(adapter, root);
	await Promise.all([
		adapter.bumpOwnVersion(pkg, '2.0.0'),
		adapter.bumpDependencyVersion(
			pkg,
			'First',
			'3.0.0',
			true,
		),
		adapter.bumpDependencyVersion(
			pkg,
			'Second',
			'4.0.0',
			false,
		),
	]);
	expect(await adapter.bumpDependencyVersion(
		pkg,
		'First',
		'3.0.0',
		true,
	)).toBe(false);
	const updated = await Bun.file(pkg.path).text();
	expect(updated).toContain('<Version>2.0.0</Version>');
	expect(updated).toContain('Version="[3.0.0]"');
	expect(updated).toContain('<Version>4.0.0</Version>');
}), sdkTestTimeoutMs);
