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

test.concurrent('Edits the imported property captured by Version at evaluation time', () => withProject(async (root, adapter) => {
	const backing = join(root, 'versions/Release.props');
	await Bun.write(backing, '<Project><PropertyGroup><ReleaseVersion>4.5.6</ReleaseVersion></PropertyGroup></Project>');
	await Bun.write(join(root, 'Unimported.props'), '<Project><PropertyGroup><ReleaseVersion>9.0.0</ReleaseVersion></PropertyGroup></Project>');
	const project = '<Project Sdk="Microsoft.NET.Sdk"><Import Project="versions/Release.props"/><PropertyGroup><Version>$(releaseversion)</Version><ReleaseVersion>7.0.0</ReleaseVersion></PropertyGroup></Project>';
	await Bun.write(join(root, 'Library.csproj'), project);
	const pkg = await scanProject(adapter, root);
	expect(pkg.version).toBe('4.5.6');
	await adapter.bumpOwnVersion(pkg, '4.6.0');
	expect((await scanProject(adapter, root)).version).toBe('4.6.0');
	expect(await Bun.file(backing).text()).toContain('<ReleaseVersion>4.6.0</ReleaseVersion>');
	expect(await Bun.file(pkg.path).text()).toBe(project);
}), sdkTestTimeoutMs);

test.concurrent.each([' Version="$(First)"', ''])('Rejects a changed reference binding after discovery (original attribute %j)', attribute => withProject(async (root, adapter) => {
	const path = join(root, 'Library.csproj');
	const original = `<Project><PropertyGroup><First>1.0.0</First><Second>1.0.0</Second></PropertyGroup><ItemGroup><PackageReference Include="Dep"${attribute}/></ItemGroup></Project>`;
	await Bun.write(path, original);
	const pkg = await scanProject(adapter, root);
	const redirected = original.replace(`Include="Dep"${attribute}`, 'Include="Dep" Version="$(Second)"');
	await Bun.write(path, redirected);
	expect(await adapter.bumpDependencyVersion(
		pkg,
		'Dep',
		'2.0.0',
		false,
	).catch((error: unknown) => String(error))).toContain('changed since the scan');
	expect(await Bun.file(path).text()).toBe(redirected);
}), sdkTestTimeoutMs);

test.concurrent('Lists computed versions and diagnoses a bump with no writable declaration', () => withProject(async (root, adapter) => {
	const path = join(root, 'Library.csproj');
	const raw = '<Project><PropertyGroup><Major>2</Major><Version>$(Major).3.0</Version></PropertyGroup></Project>';
	await Bun.write(path, raw);
	const pkg = await scanProject(adapter, root);
	expect(pkg.version).toBe('2.3.0');
	expect(await adapter.bumpOwnVersion(pkg, '3.0.0').catch((error: unknown) => String(error))).toContain('no single writable workspace declaration');
	expect(await Bun.file(path).text()).toBe(raw);
}), sdkTestTimeoutMs);

test.concurrent('Explains a fixed version assigned by a pack target before editing the project', () => withProject(async (root, adapter) => {
	const path = join(root, 'Library.csproj');
	const raw = `<Project Sdk="Microsoft.NET.Sdk"><Target Name="SetReleaseVersion" BeforeTargets="GenerateNuspec">
		<PropertyGroup><PackageVersion>4.5.6</PackageVersion></PropertyGroup></Target></Project>`;
	await Bun.write(path, raw);
	const pkg = await scanProject(adapter, root);
	const outcome = await adapter.bumpOwnVersion(pkg, '1.0.1').catch((error: unknown) => String(error));
	expect(outcome).toContain('SetReleaseVersion');
	expect(await Bun.file(path).text()).toBe(raw);
}), sdkTestTimeoutMs);

test.concurrent('Lists the nuspec package and identifies its owner when a bump is requested', () => withProject(async (root, adapter) => {
	const path = join(root, 'Library.csproj');
	const raw = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><Version>1.0.0</Version><NuspecFile>pack/Product.nuspec</NuspecFile><NuspecProperties>product=Shipping.Product</NuspecProperties></PropertyGroup></Project>';
	const manifest = '<package><metadata><id>$product$</id><version>4.0.0</version><authors>Example</authors><description>Example</description></metadata></package>';
	await Bun.write(path, raw);
	await Bun.write(join(root, 'pack/Product.nuspec'), manifest);
	const pkg = await scanProject(adapter, root);
	expect([pkg.name, pkg.version]).toEqual(['Shipping.Product', '4.0.0']);
	const error = await adapter.bumpOwnVersion(pkg, '4.0.1').catch((cause: unknown) => String(cause));
	expect(error).toContain('Product.nuspec');
	expect(await Bun.file(path).text()).toBe(raw);
	expect(await Bun.file(join(root, 'pack/Product.nuspec')).text()).toBe(manifest);
}), sdkTestTimeoutMs);
