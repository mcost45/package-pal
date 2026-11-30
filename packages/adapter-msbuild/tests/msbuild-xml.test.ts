import { join } from 'path';
import { assertDefined } from '@package-pal/util';
import { XML } from 'bun';
import {
	expect,
	test,
} from 'bun:test';
import {
	createWorkspace,
	removeWorkspace,
	scanProject,
	sdkTestTimeoutMs,
} from './fixtures.ts';
import { MsbuildAdapter } from '@package-pal/adapter-msbuild';

test.concurrent.each([
	'project',
	'dependency',
	'property',
])('Bumping a %s version preserves XML document content and decoded values', async (target) => {
	const root = createWorkspace();
	const path = join(root, 'Library.csproj');
	const prefix = '<?xml version="1.0" encoding="utf-8"?>\r\n<!-- <Project> in a comment -->\r\n';
	const suffix = '\r\n<!-- </Project> in a comment -->\r\n<?finished yes?>\r\n';
	await Bun.write(path, prefix + `<Project Sdk="Microsoft.NET.Sdk" xmlns="http://schemas.microsoft.com/developer/msbuild/2003">
  <PropertyGroup>
    <Version>1.0.0</Version>
    <DependencyVersion>2.0.0</DependencyVersion>
    <Description>A &amp; B &#x1F680;<![CDATA[ <raw>]]><!-- split --> tail</Description>
  </PropertyGroup>
  <!-- keep build settings -->
  <ItemGroup><PackageReference Include="External.Lib" Version="${target === 'property' ? '$(DependencyVersion)' : '2.0.0'}" /></ItemGroup>
  <Target Name="Build"><Message Text="A &amp; B &quot;quoted&quot;" /></Target>
  </Project>` + suffix);
	try {
		const adapter = new MsbuildAdapter();
		const pkg = assertDefined((await Array.fromAsync(adapter.scanPackages(
			['*.csproj'],
			undefined,
			root,
		)))[0]);
		if (target === 'project') await adapter.bumpOwnVersion(pkg, '1.0.1');
		else await adapter.bumpDependencyVersion(
			pkg,
			'External.Lib',
			'3.0.0',
			true,
		);
		const updated = await Bun.file(path).text();
		expect(updated.startsWith(prefix)).toBe(true);
		expect(updated.endsWith(suffix)).toBe(true);
		expect(XML.parse(updated)).toMatchObject({Project: {
			'@xmlns': 'http://schemas.microsoft.com/developer/msbuild/2003',
			'PropertyGroup': {
				Version: target === 'project' ? '1.0.1' : '1.0.0',
				DependencyVersion: target === 'property' ? '3.0.0' : '2.0.0',
				Description: 'A & B 🚀 <raw> tail',
			},
			'ItemGroup': {PackageReference: {
				'@Include': 'External.Lib',
				'@Version': target === 'property' ? '[$(DependencyVersion)]' : target === 'dependency' ? '[3.0.0]' : '2.0.0',
			}},
			'Target': { Message: { '@Text': 'A & B "quoted"' } },
		}});
		expect(updated).toContain('<!-- split -->');
		expect(updated).toContain('<!-- keep build settings -->');
	} finally {
		removeWorkspace(root);
	}
}, sdkTestTimeoutMs);

test.concurrent.each([
	'utf-16le',
	'utf-16be',
	'utf-32',
	'iso-8859-1',
])('Reads and bumps an %s project without corrupting text', async (encoding) => {
	const root = createWorkspace();
	const path = join(root, 'Library.csproj');
	const description = 'café\u0085fin';
	const raw = `<?xml version="1.0" encoding="${encoding}"?><Project><PropertyGroup><Version>1.0.0</Version><Description>${description}</Description><Title>&#x1F680; &#x65E5;</Title></PropertyGroup></Project>`;
	const encode = (value: string) => {
		if (encoding === 'iso-8859-1') return Buffer.from(value, 'latin1');
		if (encoding === 'utf-32') return Buffer.from(Uint32Array.from(value, ch => assertDefined(ch.codePointAt(0))).buffer);
		const bytes = Buffer.from(value, 'utf16le');
		return encoding === 'utf-16be' ? bytes.swap16() : bytes;
	};
	try {
		await Bun.write(path, encode(encoding === 'iso-8859-1' ? raw : '\uFEFF' + raw));
		const adapter = new MsbuildAdapter();
		const pkg = await scanProject(adapter, root);
		expect(pkg.version).toBe('1.0.0');
		await adapter.bumpOwnVersion(pkg, '1.0.1');
		expect((await scanProject(adapter, root)).version).toBe('1.0.1');
		expect(Buffer.from(await Bun.file(path).bytes()).includes(encode(description))).toBe(true);
		const title = await Bun.$`dotnet msbuild ${path} -nologo -getProperty:Title`.quiet().text();
		expect(title.trim()).toBe('🚀 日');
	} finally {
		removeWorkspace(root);
	}
}, sdkTestTimeoutMs);

test.concurrent.each([
	['UnquotedValue', '<Project Invalid=UnquotedValue><PropertyGroup><Version>1.0.0</Version></PropertyGroup></Project>'],
	['NotAProject', '<NotAProject/>'],
])('Reports the invalid token %s without overwriting the project', async (token, malformed) => {
	const root = createWorkspace();
	const path = join(root, 'Library.csproj');
	try {
		await Bun.write(path, '<Project><PropertyGroup><Version>1.0.0</Version></PropertyGroup></Project>');
		const adapter = new MsbuildAdapter();
		const pkg = await scanProject(adapter, root);
		await Bun.write(path, malformed);
		const error = await adapter.bumpOwnVersion(pkg, '1.0.1').catch((cause: unknown) => String(cause));
		expect(error).toContain(token);
		expect(await Bun.file(path).text()).toBe(malformed);
	} finally {
		removeWorkspace(root);
	}
}, sdkTestTimeoutMs);
