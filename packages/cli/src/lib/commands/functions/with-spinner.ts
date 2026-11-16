import { spinner } from '@clack/prompts';
import { CommandCancelledError } from '../../output.ts';
import { getTerminalInput } from '../../terminal-input.ts';

/** Use for read-only work; leave hook and subprocess output visible during writes. */
export const withSpinner = async <T>(
	enabled: boolean,
	message: string,
	task: () => Promise<T>,
	completed: (result: T) => string,
) => {
	if (!enabled) return task();
	const input = getTerminalInput();
	const cancellation = Promise.withResolvers<never>();
	const keyboardCancellation = new AbortController();
	const wasRaw = input.isRaw;
	const wasFlowing = input.readableFlowing;
	let signal: 'SIGINT' | 'SIGTERM' = 'SIGINT';
	const interrupt = () => {
		signal = 'SIGINT';
	};
	const terminate = () => {
		signal = 'SIGTERM';
	};
	const cancelKeyboard = (chunk: Buffer | string) => {
		if (typeof chunk === 'string' ? chunk.includes('\x03') : chunk.includes(3)) {
			signal = 'SIGINT';
			keyboardCancellation.abort();
		}
	};
	const progress = spinner({
		withGuide: false,
		// The animated renderer installs a keyboard blocker that calls exit(0).
		// Keep progress visible while the CLI owns keyboard cancellation and cleanup.
		accessible: true,
		signal: keyboardCancellation.signal,
		onCancel: () => { cancellation.reject(new CommandCancelledError(signal)); },
	});
	// Record the signal before Clack handles it and calls onCancel.
	process.once('SIGINT', interrupt);
	process.once('SIGTERM', terminate);
	try {
		progress.start(message);
		// Do not initialize readline's shared key decoder before Clack's prompts.
		// Only inspect Ctrl+C bytes while read-only work is pending.
		input.setRawMode(true);
		input.on('data', cancelKeyboard);
		input.resume();
		// The task is read-only. Its eventual result must never resume a cancelled
		// command. The CLI exits after cleanup so pending I/O cannot delay shutdown.
		const result = await Promise.race([Promise.resolve().then(task), cancellation.promise]);
		if (progress.isCancelled) throw new CommandCancelledError(signal);
		progress.stop(completed(result));
		return result;
	} catch (error) {
		if (!progress.isCancelled) progress.error(`${message} failed.`);
		throw error;
	} finally {
		if (wasFlowing !== true) input.pause();
		input.removeListener('data', cancelKeyboard);
		input.setRawMode(wasRaw);
		process.removeListener('SIGINT', interrupt);
		process.removeListener('SIGTERM', terminate);
	}
};
