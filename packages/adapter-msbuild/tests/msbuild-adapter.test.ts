import { join } from 'path';
import { noOp } from '@package-pal/util';
import { XML } from 'bun';
import {
	afterEach,
	beforeEach,
	expect,
	test,
} from 'bun:test';
import {
	createWorkspace,
	removeWorkspace,
	scanProject,
} from './fixtures.ts';
import { MsbuildAdapter } from '@package-pal/adapter-msbuild';

let root: string;
let adapter: MsbuildAdapter;
beforeEach(() => {
	root = createWorkspace();
	adapter = new MsbuildAdapter();
});
afterEach(() => {
	removeWorkspace(root);
});
const writeProject = (xml: string) => Bun.write(join(root, 'Library.csproj'), xml);
const readProject = () => Bun.file(join(root, 'Library.csproj')).text();

test.each([
	['<PackageId>Package.Name</PackageId><AssemblyName>Assembly.Name</AssemblyName>', 'Package.Name'],
	['<AssemblyName>Assembly.Name</AssemblyName>', 'Assembly.Name'],
	['<TargetFramework>net8.0</TargetFramework>', 'Library'],
])('Discovers project name %s as %s', async (properties, expected) => {
	await writeProject('<Project><PropertyGroup>' + properties + '</PropertyGroup></Project>');
	expect((await scanProject(adapter, root)).name).toBe(expected);
});

test.each(['../Other/Other.csproj', '..\\Other\\Other.csproj'])('Resolves project reference %s to its declared package name', async (reference) => {
	await Bun.write(join(root, 'Other/Other.csproj'), '<Project><PropertyGroup><PackageId>Referenced.Package</PackageId></PropertyGroup></Project>');
	await Bun.write(join(root, 'Consumer/Consumer.csproj'), '<Project><ItemGroup><ProjectReference Include="' + reference + '"/></ItemGroup></Project>');
	const pkg = await scanProject(
		adapter,
		root,
		'Consumer/Consumer.csproj',
	);
	expect(pkg.localDependencies).toEqual(['Referenced.Package']);
});

test('Discovers package references declared with Include and Update', async () => {
	await writeProject('<Project><ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.3"/><PackageReference Update="Internal.Package" Version="1.2.3"/></ItemGroup></Project>');
	expect((await scanProject(adapter, root)).localDependencies).toEqual(['Newtonsoft.Json', 'Internal.Package']);
});

test.each([
	['<PropertyGroup><Version>1.0.0</Version></PropertyGroup>', '1.1.0'],
	['<PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>', '1.1.0'],
	['<PropertyGroup Condition="Debug"><Version>2.0.0</Version></PropertyGroup><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>', '1.1.0'],
])('Bumps a project version while preserving its other properties: %s', async (content, version) => {
	await writeProject('<Project>' + content + '</Project>');
	const pkg = await scanProject(adapter, root);
	await adapter.bumpOwnVersion(pkg, version);
	expect((await scanProject(new MsbuildAdapter(), root)).version).toBe('1.1.0');
	expect(await readProject()).toContain('<Version>1.1.0</Version>');
	if (content.includes('net8.0'))
		expect(await readProject()).toContain('<TargetFramework>net8.0</TargetFramework>');
	if (content.includes('Condition'))
		expect(await readProject()).toContain('<PropertyGroup Condition="Debug"><Version>2.0.0</Version></PropertyGroup>');
});

test('Inserts a version into an unconditional property group', async () => {
	await writeProject('<Project><PropertyGroup Condition="Debug"><TargetFramework>net8.0</TargetFramework></PropertyGroup><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>');
	await adapter.bumpOwnVersion(await scanProject(adapter, root), '1.1.0');
	expect(XML.parse(await readProject())).toMatchObject({Project: {PropertyGroup: [{
		'@Condition': 'Debug',
		'TargetFramework': 'net8.0',
	}, {
		TargetFramework: 'net8.0',
		Version: '1.1.0',
	}]}});
});

test.each([[
	'1.1.0-beta.1',
	'1.1.0',
	'beta.1',
], [
	'1.2.0',
	'1.2.0',
	'',
]])('Bumps a split project version to %s', async (
	version,
	prefix,
	suffix,
) => {
	await writeProject('<Project><PropertyGroup><VersionPrefix>1.0.0</VersionPrefix><VersionSuffix>alpha</VersionSuffix></PropertyGroup></Project>');
	const pkg = await scanProject(adapter, root);
	expect(pkg.version).toBe('1.0.0-alpha');
	await adapter.bumpOwnVersion(pkg, version);
	expect((await scanProject(adapter, root)).version).toBe(version);
	expect(XML.parse(await readProject())).toMatchObject({Project: {PropertyGroup: {
		VersionPrefix: prefix,
		VersionSuffix: suffix,
	}}});
});

test('Preserves conditional version overrides while changing the unconditional version', async () => {
	const conditional = '<Version Condition="Release">1.0.0</Version>';
	await writeProject('<Project><PropertyGroup>' + conditional + '</PropertyGroup></Project>');
	await adapter.bumpOwnVersion(await scanProject(adapter, root), '1.1.0');
	expect(await readProject()).toContain(conditional);
	expect(await readProject()).toContain('<Version>1.1.0</Version>');
});

test('Repeated version updates leave a single version declaration', async () => {
	await writeProject('<Project><PropertyGroup><Version>1.0.0</Version></PropertyGroup></Project>');
	const pkg = await scanProject(adapter, root);
	await adapter.bumpOwnVersion(pkg, '1.1.0');
	await adapter.bumpOwnVersion(pkg, '1.1.0');
	expect(XML.parse(await readProject())).toEqual({ Project: { PropertyGroup: { Version: '1.1.0' } } });
});

test.each([
	['<PackageReference Include="Dep" Version="1.0.0"/>', '<PackageReference Include="Dep" Version="1.1.0"/>'],
	['<PackageReference\n Version="1.0.0"\n Include="Dep"\n />', '<PackageReference\n Version="1.1.0"\n Include="Dep"\n />'],
	['<PackageReference Include="Dep"><Version>1.0.0</Version></PackageReference>', '<PackageReference Include="Dep"><Version>1.1.0</Version></PackageReference>'],
	['<PackageReference Include="Dep" Version="1.0.0" Condition="Debug"/>', '<PackageReference Include="Dep" Version="1.1.0" Condition="Debug"/>'],
])('Bumps a dependency while preserving its declaration metadata: %s', async (reference, expected) => {
	await writeProject('<Project><ItemGroup>' + reference + '</ItemGroup></Project>');
	const changed = await adapter.bumpDependencyVersion(
		await scanProject(adapter, root),
		'Dep',
		'1.1.0',
		true,
	);
	expect(changed).toBe(true);
	expect(XML.parse(await readProject())).toEqual(XML.parse('<Project><ItemGroup>' + expected + '</ItemGroup></Project>'));
});

test.each([
	'$(UnresolvedVersion)',
	'1.*',
	'[1.0,2.0)',
])('Preserves unsupported or unresolved dependency version %s', async (version) => {
	const raw
		= '<Project><ItemGroup><PackageReference Include="Dep" Version="'
			+ version
			+ '"/></ItemGroup></Project>';
	await writeProject(raw);
	expect(await adapter.bumpDependencyVersion(
		await scanProject(adapter, root),
		'Dep',
		'1.1.0',
		true,
	)).toBe(false);
	expect(await readProject()).toBe(raw);
});

test('Matches dependency names literally when they contain special characters', async () => {
	await writeProject('<Project><ItemGroup><PackageReference Include="My.Dependency+Special(Name)" Version="1.0.0"/><PackageReference Include="Other" Version="1.0.0"/></ItemGroup></Project>');
	await adapter.bumpDependencyVersion(
		await scanProject(adapter, root),
		'My.Dependency+Special(Name)',
		'1.1.0',
		true,
	);
	expect(XML.parse(await readProject())).toMatchObject({Project: {ItemGroup: {PackageReference: [{
		'@Include': 'My.Dependency+Special(Name)',
		'@Version': '1.1.0',
	}, {
		'@Include': 'Other',
		'@Version': '1.0.0',
	}]}}});
});

test('Updates every conditional declaration of a dependency', async () => {
	await writeProject('<Project><ItemGroup><PackageReference Include="Dep" Version="1.0.0" Condition="Debug"/><PackageReference Include="Dep" Version="1.0.0" Condition="Release"/></ItemGroup></Project>');
	await adapter.bumpDependencyVersion(
		await scanProject(adapter, root),
		'Dep',
		'1.1.0',
		true,
	);
	expect(XML.parse(await readProject())).toMatchObject({Project: {ItemGroup: {PackageReference: [{
		'@Include': 'Dep',
		'@Version': '1.1.0',
		'@Condition': 'Debug',
	}, {
		'@Include': 'Dep',
		'@Version': '1.1.0',
		'@Condition': 'Release',
	}]}}});
});

test('Writes XML special characters as decoded dependency version values', async () => {
	await writeProject('<Project><ItemGroup><PackageReference Include="Dep" Version="1.0.0"/></ItemGroup></Project>');
	await adapter.bumpDependencyVersion(
		await scanProject(adapter, root),
		'Dep',
		'1.1.0-alpha<>&"\'',
		true,
	);
	expect(XML.parse(await readProject())).toMatchObject({ Project: { ItemGroup: { PackageReference: { '@Version': '1.1.0-alpha<>&"\'' } } } });
});

test.each([
	[
		'^1.0.0',
		true,
		'1.1.0',
	],
	[
		'^1.0.0',
		false,
		'^1.1.0',
	],
	[
		'~1.0.0',
		false,
		'~1.1.0',
	],
	[
		'workspace:^1.0.0',
		false,
		'workspace:^1.1.0',
	],
])('Updates dependency version %s with exact=%s to %s', async (
	version,
	exact,
	expected,
) => {
	await writeProject('<Project><ItemGroup><PackageReference Include="Dep" Version="'
		+ version
		+ '"/></ItemGroup></Project>');
	await adapter.bumpDependencyVersion(
		await scanProject(adapter, root),
		'Dep',
		'1.1.0',
		exact,
	);
	expect(XML.parse(await readProject())).toMatchObject({ Project: { ItemGroup: { PackageReference: { '@Version': expected } } } });
});

test('Reports the old and new dependency versions through the configured logger', async () => {
	await writeProject('<Project><ItemGroup><PackageReference Include="Dep" Version="1.0.0"/><PackageVersion Include="Dep" Version="2.0.0"/></ItemGroup></Project>');
	const messages: unknown[] = [];
	await adapter.bumpDependencyVersion(
		await scanProject(adapter, root),
		'Dep',
		'1.1.0',
		true,
		{
			debug: noOp,
			info: (message) => {
				messages.push(message);
			},
			warn: noOp,
			error: noOp,
		},
	);
	expect(messages).toContain('Updating \'Library\' PackageReference \'Dep\': 1.0.0 → 1.1.0.');
	expect(messages).toContain('Updating \'Library\' PackageVersion \'Dep\': 2.0.0 → 1.1.0.');
});
