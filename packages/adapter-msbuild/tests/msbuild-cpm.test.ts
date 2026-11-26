import { join } from 'path';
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

test.each([
	undefined,
	true,
	false,
])('Updates the owning manifest when central version management is %s', async (enabled) => {
	const cpmPath = join(root, 'Directory.Packages.props');
	const projectPath = join(root, 'src/Library/Library.csproj');
	const property
		= enabled === undefined
			? ''
			: '<PropertyGroup><ManagePackageVersionsCentrally>'
				+ String(enabled)
				+ '</ManagePackageVersionsCentrally></PropertyGroup>';
	const central
		= '<Project>'
			+ property
			+ '<ItemGroup><PackageVersion Include="Dep" Version="1.0.0"/></ItemGroup></Project>';
	const project
		= '<Project><ItemGroup><PackageReference Include="Dep" Version="1.0.0"/></ItemGroup></Project>';
	await Bun.write(cpmPath, central);
	await Bun.write(projectPath, project);
	const pkg = await scanProject(
		adapter,
		root,
		'src/Library/Library.csproj',
	);
	expect(await adapter.bumpDependencyVersion(
		pkg,
		'Dep',
		'2.0.0',
		true,
	)).toBe(true);
	// These files are consumed by MSBuild; their location and schema are independent output contracts.
	if (enabled === false) {
		expect(await Bun.file(cpmPath).text()).toBe(central);
		expect(XML.parse(await Bun.file(projectPath).text())).toMatchObject({Project: {ItemGroup: {PackageReference: {
			'@Include': 'Dep',
			'@Version': '2.0.0',
		}}}});
	} else {
		expect(await Bun.file(projectPath).text()).toBe(project);
		expect(XML.parse(await Bun.file(cpmPath).text())).toMatchObject({Project: {ItemGroup: {PackageVersion: {
			'@Include': 'Dep',
			'@Version': '2.0.0',
		}}}});
	}
});

test('Updates a project reference that is absent from central management', async () => {
	const central
		= '<Project><ItemGroup><PackageVersion Include="Other" Version="1.0.0"/></ItemGroup></Project>';
	await Bun.write(join(root, 'Directory.Packages.props'), central);
	await Bun.write(join(root, 'Library.csproj'), '<Project><ItemGroup><PackageReference Include="Dep" Version="5.0.0"/></ItemGroup></Project>');
	const pkg = await scanProject(adapter, root);
	expect(await adapter.bumpDependencyVersion(
		pkg,
		'Dep',
		'6.0.0',
		true,
	)).toBe(true);
	expect(await Bun.file(join(root, 'Directory.Packages.props')).text()).toBe(central);
	expect(XML.parse(await Bun.file(pkg.path).text())).toMatchObject({Project: {ItemGroup: {PackageReference: {
		'@Include': 'Dep',
		'@Version': '6.0.0',
	}}}});
});

test('Preserves all concurrent version edits to a project', async () => {
	await Bun.write(join(root, 'Library.csproj'), '<Project><PropertyGroup><Version>1.0.0</Version></PropertyGroup><ItemGroup><PackageReference Include="First" Version="1.0.0"/><PackageReference Include="Second" Version="1.0.0"/></ItemGroup></Project>');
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
			true,
		),
	]);
	expect((await scanProject(new MsbuildAdapter(), root)).version).toBe('2.0.0');
	expect(XML.parse(await Bun.file(pkg.path).text())).toMatchObject({Project: {
		PropertyGroup: { Version: '2.0.0' },
		ItemGroup: {PackageReference: [{
			'@Include': 'First',
			'@Version': '3.0.0',
		}, {
			'@Include': 'Second',
			'@Version': '4.0.0',
		}]},
	}});
});

test('Preserves concurrent edits to a central version file', async () => {
	await Bun.write(join(root, 'Directory.Packages.props'), '<Project><ItemGroup><PackageVersion Include="First" Version="1.0.0"/><PackageVersion Include="Second" Version="1.0.0"/></ItemGroup></Project>');
	await Bun.write(join(root, 'Library.csproj'), '<Project><ItemGroup><PackageReference Include="First"/><PackageReference Include="Second"/></ItemGroup></Project>');
	const pkg = await scanProject(adapter, root);
	await Promise.all([adapter.bumpDependencyVersion(
		pkg,
		'First',
		'2.0.0',
		true,
	), adapter.bumpDependencyVersion(
		pkg,
		'Second',
		'3.0.0',
		true,
	)]);
	expect(XML.parse(await Bun.file(join(root, 'Directory.Packages.props')).text())).toMatchObject({Project: {ItemGroup: {PackageVersion: [{
		'@Include': 'First',
		'@Version': '2.0.0',
	}, {
		'@Include': 'Second',
		'@Version': '3.0.0',
	}]}}});
});

test('Allows a successful edit after a previous edit of the same project failed', async () => {
	const path = join(root, 'Library.csproj');
	await Bun.write(path, '<Project/>');
	const pkg = await scanProject(adapter, root);
	await Bun.write(path, '<NotAProject/>');
	expect(adapter.bumpOwnVersion(pkg, '2.0.0')).rejects.toThrow(SyntaxError);
	await Bun.write(path, '<Project/>');
	await adapter.bumpOwnVersion(pkg, '2.0.0');
	expect((await scanProject(new MsbuildAdapter(), root)).version).toBe('2.0.0');
});

test('Repeating a reference edit reports the persisted version as unchanged', async () => {
	await Bun.write(join(root, 'Directory.Packages.props'), '<Project><ItemGroup><PackageVersion Include="Lib" Version="[1.0.0]"/></ItemGroup></Project>');
	await Bun.write(join(root, 'Library.csproj'), '<Project><ItemGroup><PackageReference Include="Lib"/></ItemGroup></Project>');
	const pkg = await scanProject(adapter, root);
	expect(await adapter.bumpDependencyVersion(
		pkg,
		'Lib',
		'2.0.0',
		true,
	)).toBe(true);
	expect(await adapter.bumpDependencyVersion(
		pkg,
		'Lib',
		'2.0.0',
		true,
	)).toBe(false);
	expect(await Bun.file(join(root, 'Directory.Packages.props')).text()).toContain('Version="[2.0.0]"');
});

test('Discovers versions for multiple centrally managed projects', async () => {
	await Bun.write(join(root, 'Directory.Packages.props'), '<Project><ItemGroup><PackageVersion Include="First" Version="1.2.3"/><PackageVersion Include="Second" Version="4.5.6"/></ItemGroup></Project>');
	await Bun.write(join(root, 'First.csproj'), '<Project/>');
	await Bun.write(join(root, 'Second.csproj'), '<Project/>');
	const packages = await Array.fromAsync(adapter.scanPackages(
		['*.csproj'],
		undefined,
		root,
	));
	expect(packages.map(pkg => ({
		name: pkg.name,
		version: pkg.version,
	}))).toEqual([{
		name: 'First',
		version: '1.2.3',
	}, {
		name: 'Second',
		version: '4.5.6',
	}]);
});
