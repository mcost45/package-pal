import { join } from 'path';
import { styleText } from 'util';
import type { Logger } from '../../configuration/types/logger.ts';
import { ExitState } from '../types/exit-state.ts';
import { StdType } from '../types/std-type.ts';
import type { SubprocessResult } from '../types/subprocess-result.ts';
import { getCommandsForShell } from './get-commands-for-shell.ts';
import { getLineBufferedWriter } from './get-line-buffered-writer.ts';
import { readStream } from './read-stream.ts';

export interface SubprocessOptions {
	debugName: string;
	shellCommand: string;
	cwd?: string | undefined;
	env?: Record<string, string | undefined> | undefined;
	signal?: AbortSignal | undefined;
	logger?: Logger | undefined;
	onStdChunk?: (chunk: string, type: StdType) => void;
}

/** Owns the child, its process group, and both output readers until all have settled. */
export const runSubprocess = async (opts: SubprocessOptions): Promise<SubprocessResult> => {
	if (opts.signal?.aborted) return { state: ExitState.Cancelled };
	const {
		commands, stderrProcessor,
	} = getCommandsForShell(opts.shellCommand);
	const subprocess = Bun.spawn(commands, {
		stdout: 'pipe',
		stderr: 'pipe',
		stdin: 'ignore',
		windowsHide: true,
		detached: process.platform !== 'win32',
		windowsVerbatimArguments: process.platform === 'win32' && commands[0] === 'cmd',
		env: {
			...process.env,
			...opts.env,
		},
		...(opts.cwd ? { cwd: opts.cwd } : {}),
	});
	const pid = subprocess.pid.toString();
	let termination: Promise<void> | undefined;
	const terminate = () => (termination ??= (async () => {
		if (process.platform === 'win32') {
			const killer = Bun.spawn([
				join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/taskkill.exe'),
				'/PID',
				pid,
				'/T',
				'/F',
			],
			{
				stdin: 'ignore',
				stdout: 'ignore',
				stderr: 'ignore',
				windowsHide: true,
				timeout: 10000,
			});
			if ((await killer.exited) !== 0 && subprocess.exitCode === null) subprocess.kill();
		} else {
			try {
				process.kill(-subprocess.pid, 'SIGKILL');
			} catch (error) {
				if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
			}
		}
	})());
	const abort = () => {
		void terminate().catch(() => {
			if (subprocess.exitCode === null) subprocess.kill();
		});
	};
	opts.signal?.addEventListener(
		'abort', abort, { once: true },
	);
	if (opts.signal?.aborted) abort();
	try {
		const read = async (source: ReadableStream<Uint8Array>, type: StdType) => {
			const prefix = `[${type === StdType.Out ? 'O' : 'E'}-${pid}]`.padEnd(14, ' ');
			const writer = getLineBufferedWriter(
				styleText('dim', prefix),
				undefined,
				type === StdType.Out
					? process.stdout.write.bind(process.stdout)
					: process.stderr.write.bind(process.stderr),
			);
			const emit = (chunk: string) => {
				if (!chunk) return;
				writer.write(chunk);
				opts.onStdChunk?.(chunk, type);
			};
			try {
				await readStream(source, (chunk) => {
					emit(type === StdType.Err ? stderrProcessor.push(chunk) : chunk);
				});
				if (type === StdType.Err) emit(stderrProcessor.end());
				writer.end();
			} catch (error) {
				await terminate();
				throw error;
			}
		};
		const readers = [read(subprocess.stdout, StdType.Out), read(subprocess.stderr, StdType.Err)];
		// Always drain siblings before propagating a reader/callback error.
		const results = await Promise.allSettled([...readers, subprocess.exited]);
		const failed = results.find(result => result.status === 'rejected');
		if (failed?.status === 'rejected') throw failed.reason;
		await termination;
		const exitCode = await subprocess.exited;
		if (opts.signal?.aborted)
			return {
				state: ExitState.Cancelled,
				exitCode,
			};
		if (exitCode !== 0) {
			opts.logger?.error(styleText('red',
				`'${opts.debugName}' command '${opts.shellCommand}' with PID ${pid} failed with exit code ${exitCode.toString()}.`));
			return {
				state: ExitState.Errored,
				exitCode,
			};
		}
		opts.logger?.debug(`Completed '${opts.debugName}' subprocess with PID ${pid}.`);
		return {
			state: ExitState.Completed,
			exitCode: 0,
		};
	} finally {
		opts.signal?.removeEventListener('abort', abort);
	}
};
