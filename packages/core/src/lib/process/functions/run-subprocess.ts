import { styleText } from 'util';
import type { Logger } from '../../configuration/types/logger.ts';
import { ExitState } from '../types/exit-state.ts';
import { StdType } from '../types/std-type.ts';
import { getCommandsForShell } from './get-commands-for-shell.ts';
import { getLineBufferedWriter } from './get-line-buffered-writer.ts';
import { readStream } from './read-stream.ts';

export const runSubprocess = async (opts: {
	debugName: string;
	shellCommand: string;
	cwd?: string;
	env?: Record<string, string | undefined>;
	signal?: AbortSignal;
	logger?: Logger;
	onStdChunk?: (chunk: string, type: StdType) => void;
}): Promise<{
	state: ExitState;
	exitCode?: number;
}> => {
	if (opts.signal?.aborted) {
		opts.logger?.debug(styleText('dim', `Skipped '${opts.debugName}' subprocess command; signal already cancelled.`));
		return { state: ExitState.Cancelled };
	}

	const {
		commands, stderrProcessor,
	} = getCommandsForShell(opts.shellCommand);
	const baseSubprocessOpts = {
		stdout: 'pipe',
		stderr: 'pipe',
		stdin: 'ignore',
		// cmd parses the command itself; CRT escaping would turn its quotes into
		// literal characters in executable paths and arguments.
		windowsVerbatimArguments: process.platform === 'win32' && commands[0] === 'cmd',
		env: {
			...process.env,
			...opts.env,
		},
	} as const;
	const subprocessOpts = {
		...baseSubprocessOpts,
		...(opts.cwd ? { cwd: opts.cwd } : {}),
		...(opts.signal ? { signal: opts.signal } : {}),
	};

	const subprocess = Bun.spawn(commands, subprocessOpts);
	const pid = subprocess.pid.toString();
	const minPrefixLen = 14;

	const [readStdout, readStderr] = (
		[{
			source: subprocess.stdout,
			type: StdType.Out,
			writer: getLineBufferedWriter(styleText('dim', `[O-${pid}]`.padEnd(minPrefixLen, ' '))),
		}, {
			source: subprocess.stderr,
			type: StdType.Err,
			writer: getLineBufferedWriter(
				styleText('yellow', styleText('dim', `[E-${pid}]`.padEnd(minPrefixLen, ' '))),
				undefined,
				process.stderr.write.bind(process.stderr),
			),
		}] as const
	).map(async ({
		source, type, writer,
	}) => {
		await readStream(source, (chunk) => {
			const processedChunk = type === StdType.Err ? stderrProcessor(chunk) : chunk;

			// Skip writing if the processor suppressed the chunk entirely (e.g. PowerShell CLIXML header)
			if (processedChunk === '' && chunk !== '') {
				return;
			}

			writer.write(processedChunk);

			if (opts.onStdChunk) {
				opts.onStdChunk(processedChunk, type);
			}
		});

		writer.flush();
	}) as [Promise<void>, Promise<void>];

	const executedCommand = commands.join(' ');
	opts.logger?.debug(styleText('dim', `Started '${opts.debugName}' subprocess command '${opts.shellCommand}' (${executedCommand}) with PID ${pid}.`));

	const [
		,,result,
	] = await Promise.all([
		readStdout,
		readStderr,
		subprocess.exited.then((exitCode) => {
			if (opts.signal?.aborted) {
				opts.logger?.debug(styleText('dim', `Cancelled '${opts.debugName}' subprocess command; PID ${pid} exited.`));
				return {
					state: ExitState.Cancelled,
					exitCode,
				};
			}

			if (exitCode !== 0) {
				opts.logger?.error(styleText('red', `'${opts.debugName}' command '${opts.shellCommand}' (${executedCommand}) with PID ${pid} failed with exit code ${exitCode.toString()}.`));
				return {
					state: ExitState.Errored,
					exitCode,
				};
			}

			opts.logger?.debug(styleText('dim', `Completed '${opts.debugName}' subprocess command; PID ${pid} exited.`));
			return {
				state: ExitState.Completed,
				exitCode,
			};
		}),
	]);

	return result;
};
