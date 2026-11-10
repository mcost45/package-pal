import { Console } from 'console';
import { stripVTControlCharacters } from 'util';
import { noOp } from '@package-pal/util';
import type { ValueOf } from '@package-pal/util';
import { ExitCode } from '@stricli/core';
import { closeTerminalInput } from './terminal-input.ts';

export class InvalidArgumentError extends Error {}

export class CommandCancelledError extends Error {
	readonly exitCode: number;

	constructor(signal: 'SIGINT' | 'SIGTERM') {
		super(`Operation cancelled by ${signal}.`);
		this.exitCode = signal === 'SIGINT' ? 130 : 143;
	}
}

export const getErrorExitCode = (error: unknown): number => {
	if (
		typeof error === 'object'
		&& error !== null
		&& 'exitCode' in error
		&& typeof error.exitCode === 'number'
		&& Number.isSafeInteger(error.exitCode)
		&& error.exitCode > 0
	) {
		return error.exitCode;
	}
	return error instanceof InvalidArgumentError ? 2 : 1;
};

export const getExitCode = (code: number): number => {
	if (Number.isSafeInteger(code) && code >= 0) return code;
	if (code === ExitCode.InvalidArgument || code === ExitCode.UnknownCommand) return 2;
	return 1;
};

const OutputMode = {
	Human: 'Human',
	Json: 'Json',
	JsonStream: 'JsonStream',
} as const;

const OutputPhase = {
	Created: 'Created',
	Redirected: 'Redirected',
	Closed: 'Closed',
} as const;

const OutputResultPhase = {
	Pending: 'Pending',
	Emitted: 'Emitted',
} as const;

export class CommandOutput {
	data: unknown = null;
	private mode: ValueOf<typeof OutputMode>;
	private phase: ValueOf<typeof OutputPhase> = OutputPhase.Created;
	private resultPhase: ValueOf<typeof OutputResultPhase> = OutputResultPhase.Pending;
	private restore = noOp;
	private readonly errors: string[] = [];
	private readonly text: string[] = [];
	private readonly write = process.stdout.write.bind(process.stdout);

	readonly json: boolean;
	constructor(json: boolean) {
		this.json = json;
		this.mode = json ? OutputMode.Json : OutputMode.Human;
	}

	get streaming() {
		return this.mode === OutputMode.JsonStream;
	}

	startStreaming() {
		if (this.json) this.mode = OutputMode.JsonStream;
	}

	close() {
		if (this.phase === OutputPhase.Closed) return;
		closeTerminalInput();
		this.restore();
		this.phase = OutputPhase.Closed;
	}

	readonly process = {
		env: process.env,
		exitCode: null as number | string | null,
		stdout: { write: (text: string) => {
			if (this.json && !this.streaming) this.text.push(text);
			else process.stdout.write(text);
		} },
		stderr: { write: (text: string) => {
			this.errors.push(text);
			if (!this.json || this.streaming) process.stderr.write(text);
		} },
	};

	redirect() {
		if (this.phase !== OutputPhase.Created)
			return () => {
				this.close();
			};
		this.phase = OutputPhase.Redirected;
		if (!this.json)
			return () => {
				this.close();
			};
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
			}) + '\n',
			callback);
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
		this.restore = () => {
			process.stdout.write = stdout;
			process.stderr.write = stderr;
			globalThis.console = originalConsole;
		};
		return () => {
			this.close();
		};
	}

	emitResult(code: number) {
		if (this.resultPhase === OutputResultPhase.Emitted) return;
		this.resultPhase = OutputResultPhase.Emitted;
		if (!this.json) return;
		this.write(JSON.stringify({
			schemaVersion: 1,
			code,
			data:
					this.data
					?? (this.text.length
						? { text: stripVTControlCharacters(this.text.join('')).trimEnd() }
						: null),
			error: code
				? stripVTControlCharacters(this.errors.join('')).trim() || 'Command failed.'
				: null,
		}) + '\n');
	}
}
