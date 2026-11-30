import { stat } from 'node:fs/promises';
import {
	basename,
	dirname,
	resolve,
} from 'node:path';
import {
	PackageAdapter,
	PackageFileMode,
	scanPackagePaths,
} from '@package-pal/core';
import type {
	BumpPackage,
	CommitBumpStage,
	Logger,
	PackageData,
	PackageFileEditor,
	PackageVersionWrite,
} from '@package-pal/core';
import {
	assertDefined,
	getCachedPromise,
	KeyedTaskQueue,
	normalisePath,
} from '@package-pal/util';
import { MsbuildHost } from './host.ts';
import type {
	EditRequest,
	EditStep,
	EvaluatedPackage,
	EditResult,
	WorkspacePlan,
	Source,
} from './host.ts';

interface Metadata {
	root: string;
	solutions: string[];
	membership: WorkspacePlan['solutions'];
	encoding: string;
	own: Source[];
	references: Map<string, Source[]>;
}

type Operation = ReturnType<typeof planWrite>;

// Preserve existing brackets. For a new pin, wrap the reference expression so
// a shared property can still supply an ordinary package version.
function pinTarget(source: Source, exact: boolean) {
	if (!source.range || source.wrapped) return;
	if (source.range === 'pin') return source;
	if (exact) return source.expression ?? source;
}

function planWrite({
	data,
	dependency,
	version,
}: PackageVersionWrite, info: Metadata, exact: boolean) {
	const sources = dependency === undefined ? info.own : info.references.get(dependency.toLowerCase()) ?? [];
	const path = resolve(data.path);
	const inputs = new Map([[path, info.encoding]]);
	const edits = Object.create(null) as EditStep['edits'];
	const add = (source: Source, value: string) => {
		const previous = edits[source.key];
		if (previous && previous.value !== value)
			throw new Error(`Conflicting edits to '${source.name}' in '${source.path}'.`);
		edits[source.key] = {
			before: source.value,
			value,
		};
		inputs.set(source.path, source.encoding);
	};
	const dash = version.indexOf('-');
	for (const source of sources) {
		const pin = pinTarget(source, exact);
		let value = version;
		if (pin === source) value = `[${version}]`;
		else if (source.range === 'range' && !exact) value = source.value;
		else if (source.part === 'prefix' && dash >= 0) value = version.slice(0, dash);
		else if (source.part === 'suffix') value = dash >= 0 ? version.slice(dash + 1) : '';
		add(source, value);
		const expression = source.expression;
		if (expression) add(expression, pin === expression ? `[${expression.value}]` : expression.value);
	}
	const step: EditStep = {
		path,
		solutions: info.solutions,
		dependency,
		version,
		edits,
	};
	return {
		data,
		root: info.root,
		exact,
		sources,
		inputs,
		step,
	};
}

const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

function metadata(pkg: EvaluatedPackage, root: string, membership: WorkspacePlan['solutions']): Metadata {
	return {
		root,
		membership,
		solutions: pkg.solutions,
		encoding: pkg.encoding,
		own: pkg.own,
		references: new Map(Object.entries(pkg.references).map(([id, sources]) => [id.toLowerCase(), sources])),
	};
}

export class MsbuildAdapter extends PackageAdapter {
	readonly name = 'msbuild';
	readonly manifestPattern = '*.*proj';
	readonly defaultPatterns = [
		'**/*.sln',
		'**/*.slnx',
		'**/*.*proj',
	];

	private readonly hosts = new Map<string, Promise<MsbuildHost>>();
	private readonly edits = new KeyedTaskQueue<string>();

	override createPreview(editor: PackageFileEditor) {
		const preview = new MsbuildAdapter(editor);
		for (const [root, host] of this.hosts) preview.hosts.set(root, host);
		return preview;
	}

	async detect(cwd: string) {
		for (const pattern of [
			'*.{sln,slnx}',
			'*/*.{sln,slnx}',
			this.manifestPattern,
			`*/${this.manifestPattern}`,
		])
			for await (const _ of new Bun.Glob(pattern).scan({ cwd })) return true;
		return false;
	}

	private host(root: string, refresh = false) {
		if (refresh) this.hosts.delete(root);
		return getCachedPromise(
			this.hosts,
			root,
			() => MsbuildHost.open(root),
		);
	}

	async* scanPackages(patterns: string[], logger?: Logger, cwd = process.cwd()): AsyncIterable<PackageData> {
		const root = resolve(cwd);
		const paths = new Set<string>();
		for await (const path of scanPackagePaths(patterns, root)) {
			if (/\.(?:slnx?|\w*proj)$/i.test(path)) paths.add(resolve(path));
			else if ((await stat(path)).isDirectory()) {
				for await (const project of new Bun.Glob(this.manifestPattern).scan({
					cwd: path,
					absolute: true,
				}))
					paths.add(resolve(project));
			}
		}
		if (!paths.size) return;
		const host = await this.host(root, true);
		logger?.debug(`Evaluating ${String(paths.size)} MSBuild workspace inputs.`);
		const {
			packages,
			solutions,
			warnings,
		} = await host.scan([...paths]);
		for (const warning of warnings) logger?.warn(warning);
		for (const pkg of packages) {
			yield {
				name: pkg.name,
				path: normalisePath(pkg.path),
				dir: basename(dirname(pkg.path)),
				version: pkg.version || undefined,
				...(pkg.versionForBump && { versionForBump: pkg.versionForBump }),
				rawContent: pkg.rawContent,
				localDependencies: pkg.localDependencies,
				adapterData: metadata(
					pkg,
					root,
					solutions,
				),
			};
		}
	}

	private async metadataFor(data: PackageData) {
		const existing = data.adapterData as Metadata | undefined;
		if (existing?.references instanceof Map && Array.isArray(existing.solutions)) return existing;
		const root = dirname(resolve(data.path));
		const host = await this.host(root);
		const {
			packages: [pkg],
			solutions,
		} = await host.scan([resolve(data.path)]);
		if (!pkg) throw new Error(`No MSBuild project found at '${data.path}'.`);
		return data.adapterData = metadata(
			pkg,
			root,
			solutions,
		);
	}

	private async operations(writes: readonly PackageVersionWrite[], exact: boolean) {
		const edits: Operation[] = [];
		for (const write of writes) edits.push(planWrite(
			write,
			await this.metadataFor(write.data),
			exact,
		));
		return Map.groupBy(edits, edit => edit.root);
	}

	private async goals(bumps: readonly BumpPackage[], packages: readonly PackageData[]) {
		const planned = new Map(bumps.map(bump => [bump.name, bump.version]));
		const plans = new Map<string, WorkspacePlan>();
		const memberships = new Set<WorkspacePlan['solutions']>();
		for (const data of packages) {
			const info = await this.metadataFor(data);
			const version = planned.get(data.name);
			const plan: WorkspacePlan = plans.get(info.root) ?? {
				packages: [],
				solutions: {},
			};
			if (!memberships.has(info.membership)) {
				Object.assign(plan.solutions, info.membership);
				memberships.add(info.membership);
			}
			plan.packages.push({
				path: resolve(data.path),
				solutions: info.solutions,
				name: data.name,
				version: version ?? data.version ?? '',
			});
			plans.set(info.root, plan);
		}
		return plans;
	}

	override async validateBumpPlan(
		bumps: readonly BumpPackage[],
		packages: readonly PackageData[],
		references: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map(),
		exact = false,
	) {
		const byName = new Map(packages.map(data => [data.name, data]));
		const writes: PackageVersionWrite[] = bumps.map(({
			name,
			version,
		}) => ({
			data: assertDefined(byName.get(name)),
			version,
		}));
		for (const [name, deps] of references)
			for (const [dependency, version] of deps) writes.push({
				data: assertDefined(byName.get(name)),
				dependency,
				version,
			});
		const goals = await this.goals(bumps, packages);
		for (const [root, edits] of await this.operations(writes, exact)) {
			const host = await this.host(root);
			await host.evaluateEdits({
				plan: assertDefined(goals.get(root)),
				steps: edits.map(edit => edit.step),
			});
		}
	}

	override async prepareBumpStages(
		bumps: readonly BumpPackage[],
		packages: readonly PackageData[],
		stages: readonly (readonly PackageVersionWrite[])[],
		exact: boolean,
	): Promise<CommitBumpStage[]> {
		const goals = await this.goals(bumps, packages);
		const operations = await Promise.all(stages.map(writes => this.operations([
			// A consumer's version can supply a computed PackageReference in the same stage.
			...writes.filter(write => write.dependency === undefined),
			...writes.filter(write => write.dependency !== undefined),
		], exact)));
		const workspaces = Array.from(goals, ([root, plan]) => {
			const groups = operations.map(stage => stage.get(root) ?? []);
			const steps = groups.flatMap(group => group.map(edit => edit.step));
			return {
				root,
				plan,
				groups,
				steps,
			};
		});
		return stages.map((_, index) => async (logger, onChanged) => {
			// A plan spanning independent workspace roots must pass preflight in all of them before writing.
			if (index === 0 && workspaces.length > 1)
				for (const workspace of workspaces) {
					const host = await this.host(workspace.root);
					await host.evaluateEdits({
						plan: workspace.plan,
						steps: workspace.steps,
					});
				}
			for (const workspace of workspaces) {
				const edits = assertDefined(workspace.groups[index]);
				const validate = index === 0 && workspaces.length === 1;
				if (!validate && !edits.length) continue;
				const request: EditRequest = validate
					? {
							plan: workspace.plan,
							steps: workspace.steps,
							stageLength: edits.length,
						}
					: {
							steps: edits.map(edit => edit.step),
							usePlannedValues: index > 0,
						};
				await this.edits.run(workspace.root, () => this.writeStage(
					workspace.root,
					edits,
					logger,
					onChanged,
					request,
				));
			}
		});
	}

	async bumpOwnVersion(data: PackageData, version: string, logger?: Logger) {
		await this.update(
			{
				data,
				version,
			},
			false,
			logger,
		);
	}

	async bumpDependencyVersion(data: PackageData, dependency: string, version: string, exact: boolean, logger?: Logger) {
		return this.update(
			{
				data,
				dependency,
				version,
			},
			exact,
			logger,
		);
	}

	private async readInputs(host: MsbuildHost, edits: Operation[]) {
		const encodings = new Map(edits.flatMap(edit => [...edit.inputs]));
		const read = (path: string) => {
			const encoding = assertDefined(encodings.get(path));
			return this.editor.read(path, bytes => (encoding === 'utf-8' ? utf8.decode(bytes) : host.decode(encoding, bytes)));
		};
		const files = Object.create(null) as Record<string, string>;
		for (const path of encodings.keys()) files[path] = await read(path);
		for (const file of await this.editor.changes()) files[resolve(file.path)] = file.content;
		const verify = async (paths: Iterable<string> = encodings.keys()) => {
			if (this.editor.mode === PackageFileMode.Preview) return;
			for (const path of paths) {
				if (await read(path) !== files[path])
					throw new Error(`File '${path}' changed during the bump. Rescan the workspace.`);
			}
		};
		return {
			files,
			encodings,
			verify,
		};
	}

	private async writeStage(root: string, edits: Operation[], logger: Logger | undefined, onChanged: (data: PackageData) => void, request: EditRequest = { steps: edits.map(edit => edit.step) }) {
		const host = await this.host(root);
		const snapshot = await this.readInputs(host, edits);
		const result = await host.evaluateEdits(request, snapshot);
		await this.save(
			edits,
			result,
			snapshot.verify,
			logger,
			onChanged,
		);
	}

	private async save(edits: Operation[], result: EditResult, verify: (paths?: Iterable<string>) => Promise<void>, logger: Logger | undefined, onChanged: (data: PackageData) => void) {
		await verify();
		const manifests = new Map(edits.map(edit => [normalisePath(edit.step.path), edit.data]));
		const saved = new Set<string>();
		for (const [index, edit] of edits.entries()) {
			const outcome = assertDefined(result.steps[index]);
			for (const path of outcome.changedPaths) {
				if (saved.has(path)) continue;
				await verify([path]);
				const {
					content,
					bytes,
				} = assertDefined(result.files[path]);
				await this.editor.write(
					path,
					content,
					bytes ? Buffer.from(bytes, 'base64') : undefined,
				);
				saved.add(path);
				const manifest = manifests.get(normalisePath(path));
				if (manifest) manifest.rawContent = content;
			}
			let changed = false;
			const updateSource = (source: Source) => {
				const { value } = assertDefined(edit.step.edits[source.key]);
				if (source.value === value) return;
				changed = true;
				if (outcome.changedPaths.includes(source.path))
					logger?.info(`Updating '${edit.data.name}' declaration '${source.name}' in '${source.path}' from '${source.value}' to '${value}'.`);
				source.value = value;
			};
			for (const source of edit.sources) {
				updateSource(source);
				if (source.expression) {
					updateSource(source.expression);
					source.wrapped = source.expression.value.startsWith('[');
				}
				if (source.range && edit.exact) source.range = 'pin';
			}
			if (edit.step.dependency === undefined) {
				edit.data.version = edit.step.version;
				if (outcome.versionForBump) edit.data.versionForBump = outcome.versionForBump;
				else delete edit.data.versionForBump;
				changed = true;
			}
			if (changed || outcome.changedPaths.length) onChanged(edit.data);
		}
	}

	private async update(write: PackageVersionWrite, exact: boolean, logger?: Logger) {
		const info = await this.metadataFor(write.data);
		return this.edits.run(info.root, async () => {
			const edit = planWrite(
				write,
				info,
				exact,
			);
			let changed = false;
			await this.writeStage(
				info.root,
				[edit],
				logger,
				() => { changed = true; },
			);
			return changed;
		});
	}
}
