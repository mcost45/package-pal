import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { KeyedTaskQueue } from '@package-pal/util';
import { hostProject } from './host-assets.ts';

export interface Source {
	key: string;
	path: string;
	name: string;
	value: string;
	part: 'full' | 'prefix' | 'suffix' | 'expression';
	encoding: string;
	range?: 'minimum' | 'pin' | 'range';
	wrapped: boolean;
	expression?: Source | null;
}

export interface PlannedPackage {
	path: string;
	solutions: string[];
	name: string;
	version: string;
}

export interface WorkspacePlan {
	packages: PlannedPackage[];
	solutions: Record<string, string[]>;
}

export interface EditStep {
	path: string;
	solutions: string[];
	dependency?: string | undefined;
	version: string;
	edits: Record<string, {
		before: string;
		value: string;
	}>;
}

export interface EditRequest {
	steps: EditStep[];
	plan?: WorkspacePlan;
	stageLength?: number;
	usePlannedValues?: boolean;
}

export interface EditResult {
	steps: {
		changedPaths: string[];
		versionForBump: string | null;
	}[];
	files: Record<string, {
		content: string;
		bytes: string | null;
	}>;
}

export interface EvaluatedPackage {
	path: string;
	solutions: string[];
	name: string;
	version: string;
	versionForBump: string | null;
	rawContent: string;
	encoding: string;
	localDependencies: string[];
	own: Source[];
	references: Record<string, Source[]>;
}

const requirement = 'The MSBuild adapter requires a compatible .NET SDK (8.0 or later).';

export class MsbuildHost {
	private readonly dotnet: string;
	private readonly project: string;
	private readonly cwd: string;
	private readonly requests = new KeyedTaskQueue<string>();
	private worker?: ReturnType<MsbuildHost['start']>;
	private idle?: ReturnType<typeof setTimeout>;

	private constructor(dotnet: string, project: string, cwd: string) {
		this.dotnet = dotnet;
		this.project = project;
		this.cwd = cwd;
	}

	static async open(cwd: string) {
		const dotnet = Bun.which('dotnet');
		if (!dotnet) throw new Error(requirement);
		return new MsbuildHost(
			dotnet,
			await hostProject(dotnet),
			cwd,
		);
	}

	private start() {
		const child = spawn(this.dotnet, [
			'msbuild',
			this.project,
			'-t:Run',
			'-nologo',
			'-v:q',
			'-nr:false',
			'-noAutoResponse',
		], {
			cwd: this.cwd,
			windowsHide: true,
			stdio: 'pipe',
			env: {
				...process.env,
				DOTNET_NOLOGO: '1',
				DOTNET_CLI_TELEMETRY_OPTOUT: '1',
			},
		});
		const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
		let diagnostic = '';
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
			diagnostic += chunk;
		});
		child.on('error', (error) => {
			diagnostic += error.message;
		});
		child.stdin.on('error', (error) => {
			diagnostic += error.message;
		});
		return {
			child,
			lines,
			diagnostic: () => diagnostic,
		};
	}

	private request<T>(input: object): Promise<T> {
		return this.requests.run(this.cwd, async () => {
			clearTimeout(this.idle);
			const worker = this.worker ??= this.start();
			try {
				worker.child.stdin.write(JSON.stringify({
					root: this.cwd,
					...input,
				}) + '\n');
				let diagnostics = '';
				for (let line = await worker.lines.next(); !line.done; line = await worker.lines.next()) {
					if (line.value.startsWith('{')) {
						const reply = JSON.parse(line.value) as { result: T } | { error: string };
						if ('error' in reply) throw new Error(reply.error);
						return reply.result;
					}
					diagnostics += line.value + '\n';
				}
				delete this.worker;
				throw new Error([worker.diagnostic().trim(), diagnostics.trim()].filter(Boolean).join('\n') || 'MSBuild exited before returning a result.');
			} finally {
				// Reuse a warm host for a scan and its edits. Interactive prompts and idle
				// API clients release it. EOF also ends the task when the parent exits.
				this.idle = setTimeout(() => {
					worker.child.stdin.end();
					delete this.worker;
				}, 150);
			}
		});
	}

	scan(paths: string[]) {
		return this.request<{
			packages: EvaluatedPackage[];
			solutions: WorkspacePlan['solutions'];
			warnings: string[];
		}>({ paths });
	}

	decode(encoding: string, bytes: Uint8Array) {
		return this.request<string>({
			encoding,
			bytes: Buffer.from(bytes).toString('base64'),
		});
	}

	evaluateEdits(request: EditRequest, inputs?: {
		files: Record<string, string>;
		encodings: Map<string, string>;
	}) {
		return this.request<EditResult>({
			...request,
			files: inputs?.files,
			encodings: inputs && Object.fromEntries(inputs.encodings),
		});
	}
}
