import {
	createHash,
	randomUUID,
} from 'node:crypto';
import {
	mkdir,
	mkdtemp,
	rename,
	rm,
} from 'node:fs/promises';
import {
	homedir,
	tmpdir,
} from 'node:os';
import {
	dirname,
	join,
	resolve,
} from 'node:path';
import { $ } from 'bun';
import driver from './host/Host.targets' with { type: 'text' };

async function cacheAsset(path: string, content: string | Uint8Array) {
	if (await Bun.file(path).exists()) return;
	await mkdir(dirname(path), { recursive: true });
	const temporary = path + '.' + randomUUID() + '.tmp';
	try {
		await Bun.write(temporary, content);
		// A concurrent CLI may have already published and loaded this revision on Windows.
		await rename(temporary, path).catch(async (error: unknown) => {
			if (!await Bun.file(path).exists()) throw error;
		});
	} finally {
		await rm(temporary, { force: true });
	}
}

async function sourceRevision(directory: string) {
	const hash = createHash('sha256').update(driver)
		.update('\0development\0');
	const sources = (await Array.fromAsync(new Bun.Glob('**/*.cs').scan(directory)))
		.filter(path => !/^(?:bin|obj)[\\/]/.test(path)).sort();
	for (const path of ['Workspace.csproj', ...sources]) {
		const bytes = await Bun.file(join(directory, path)).bytes();
		const digest = createHash('sha256').update(bytes)
			.digest();
		hash.update(path).update('\0')
			.update(digest);
	}
	return hash.digest('hex').slice(0, 20);
}

async function developmentDirectory(dotnet: string, source: string, cache: string) {
	for (;;) {
		const revision = await sourceRevision(source);
		const directory = join(cache, revision);
		const assembly = join(directory, 'Workspace.dll');
		if (await Bun.file(assembly).exists()) return directory;

		// Each build owns its intermediates, including when two linked CLIs start together.
		const stage = await mkdtemp(join(tmpdir(), 'package-pal-msbuild-'));
		try {
			const output = join(stage, 'out');
			const build = await $`${dotnet} build Workspace.csproj -c Release --artifacts-path ${stage} --output ${output} --nologo`
				.cwd(source).quiet()
				.nothrow();
			if (build.exitCode) throw new Error(`Could not build the development MSBuild helper.\n${build.text()}${build.stderr.toString()}`.trim());
			// An editor may save another change while the compiler is running.
			if (await sourceRevision(source) !== revision) continue;
			await cacheAsset(assembly, await Bun.file(join(output, 'Workspace.dll')).bytes());
			return directory;
		} finally {
			await rm(stage, {
				recursive: true,
				force: true,
			});
		}
	}
}

export async function hostProject(dotnet: string) {
	const home = process.env.XDG_CACHE_HOME ?? (process.platform === 'win32' ? process.env.LOCALAPPDATA : undefined) ?? join(homedir(), '.cache');
	const cache = resolve(
		home,
		'package-pal',
		'msbuild',
	);
	const source = join(import.meta.dirname, 'host');
	let directory: string;
	if (!Bun.isStandaloneExecutable && await Bun.file(join(source, 'Workspace.csproj')).exists()) {
		directory = await developmentDirectory(
			dotnet,
			source,
			cache,
		);
	} else {
		const { default: asset } = await import('./host/bin/Release/net8.0/Workspace.dll', { with: { type: 'file' } });
		const assembly = await Bun.file(resolve(import.meta.dirname, asset)).bytes();
		const revision = createHash('sha256').update(driver)
			.update(assembly)
			.digest('hex')
			.slice(0, 20);
		directory = join(cache, revision);
		await cacheAsset(join(directory, 'Workspace.dll'), assembly);
	}
	const project = join(directory, 'Host.targets');
	await cacheAsset(project, driver);
	return project;
}
