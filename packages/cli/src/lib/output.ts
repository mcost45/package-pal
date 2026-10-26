import { Console } from 'console';
import { stripVTControlCharacters } from 'util';
import { noOp } from '@package-pal/util';
import { ExitCode } from '@stricli/core';

export class InvalidArgumentError extends Error {}

export const getErrorExitCode = (error: unknown): number => {
	if (typeof error === 'object' && error !== null && 'exitCode' in error
		&& typeof error.exitCode === 'number' && Number.isSafeInteger(error.exitCode) && error.exitCode > 0) {
		return error.exitCode;
	}
	return error instanceof InvalidArgumentError ? 2 : 1;
};

export const getExitCode = (code: number): number => {
	if (Number.isSafeInteger(code) && code >= 0) return code;
	if (code === ExitCode.InvalidArgument || code === ExitCode.UnknownCommand) return 2;
	return 1;
};

export class CommandOutput {
	data: unknown = null;
	streaming = false;
	private readonly errors: string[] = [];
	private readonly text: string[] = [];
	private readonly write = process.stdout.write.bind(process.stdout);

	readonly json: boolean;
	constructor(json: boolean) {
		this.json = json;
	}

	readonly process = {
		env: process.env,
		exitCode: null as number | string | null,
		stdout: { write: (text: string) => {
			if (this.json) this.text.push(text);
			else process.stdout.write(text);
		} },
		stderr: { write: (text: string) => {
			this.errors.push(text);
			if (!this.json) process.stderr.write(text);
		} },
	};

	redirect() {
		if (!this.json) return noOp;
		const stdout = process.stdout.write.bind(process.stdout);
		const stderr = process.stderr.write.bind(process.stderr);
		const redirect = (stream: 'stdout' | 'stderr') => new Proxy(stdout, { apply: (
			_target, _receiver, args: Parameters<typeof stdout>,
		) => {
			if (!this.streaming) return stderr(...args);
			const callback = typeof args[1] === 'function' ? args[1] : args[2];
			return this.write(JSON.stringify({
				schemaVersion: 1,
				type: 'output',
				stream,
				text: stripVTControlCharacters(String(args[0])),
			}) + '\n', callback);
		} });
		process.stdout.write = redirect('stdout');
		process.stderr.write = redirect('stderr');
		// Bun's native console can bypass process.stdout.write.
		const originalConsole = console;
		globalThis.console = new Console({
			stdout: process.stdout,
			stderr: process.stderr,
			colorMode: false,
		});
		return () => {
			process.stdout.write = stdout;
			process.stderr.write = stderr;
			globalThis.console = originalConsole;
		};
	}

	finish(code: number) {
		if (!this.json) return;
		this.write(JSON.stringify({
			schemaVersion: 1,
			code,
			data: this.data ?? (this.text.length ? { text: stripVTControlCharacters(this.text.join('')).trimEnd() } : null),
			error: code ? stripVTControlCharacters(this.errors.join('')).trim() || 'Command failed.' : null,
		}) + '\n');
	}
}
