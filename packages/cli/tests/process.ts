import { join } from 'path';

// Includes CLI and SDK startup on smaller runners.
export const processTimeoutMs = 30000;
// Watch tests may await startup, a failed cycle, and recovery before cleanup.
export const integrationTestTimeoutMs = 90000;

export const startProcess = (command: string[], options: {
	cwd: string;
	env?: Record<string, string | undefined>;
	stdin?: 'pipe';
}) => {
	// Own the whole Bun fixture tree from startup, including detached descendants.
	const windowsJob = process.platform === 'win32' && command[0] === process.execPath;
	const child = Bun.spawn(windowsJob
		? [
				process.execPath,
				'--no-orphans',
				...command.slice(1),
			]
		: command, {
		cwd: options.cwd,
		env: {
			...process.env,
			// Parallel workers can inherit FORCE_COLOR, which overrides NO_COLOR.
			NO_COLOR: '1',
			FORCE_COLOR: '0',
			...options.env,
		},
		stdin: options.stdin ?? 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		detached: process.platform !== 'win32',
		windowsHide: true,
	});
	const stdoutReader = child.stdout.getReader();
	const stderrReader = child.stderr.getReader();
	const listeners = new Set<() => void>();
	let stdout = '';
	let stderr = '';
	let finished = false;
	let readError: unknown;
	const output = () => stdout + stderr;
	const notify = () => {
		for (const listener of listeners) listener();
	};
	const read = async (reader: typeof stdoutReader, append: (chunk: string) => void) => {
		const decoder = new TextDecoder();
		try {
			for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
				append(decoder.decode(chunk.value, { stream: true }));
				notify();
			}
			append(decoder.decode());
			notify();
		} catch (error) {
			readError = error;
		}
	};
	// Exit alone is not completion: the final bytes may still be in the pipes.
	const completion = Promise.all([
		child.exited,
		read(stdoutReader, (chunk) => { stdout += chunk; }),
		read(stderrReader, (chunk) => { stderr += chunk; }),
	]).catch((error: unknown) => {
		readError = error;
	})
		.then(() => {
			finished = true;
			notify();
		});
	const diagnostic = (message: string, cause?: unknown) => new Error(`${message}\nCommand: ${command.join(' ')}\n${output()}`, { cause });
	const waitUntil = (
		matches: () => boolean,
		description: string,
		timeoutMs: number,
	) => new Promise<void>((resolve, reject) => {
		const finish = (error?: Error) => {
			clearTimeout(timeout);
			listeners.delete(check);
			if (error) reject(error);
			else resolve();
		};
		const check = () => {
			if (matches()) finish();
			else if (finished) finish(diagnostic(`Process exited before ${description}. Exit code: ${String(child.exitCode)}.`));
		};
		// This is a failure deadline, never a delay used to establish readiness.
		const timeout = setTimeout(() => {
			finish(diagnostic(`Timed out after ${timeoutMs.toString()}ms waiting for ${description}.`));
		}, timeoutMs);
		listeners.add(check);
		check();
	});
	const terminate = async () => {
		if (finished) return;
		if (windowsJob) {
			if (child.exitCode === null) child.kill('SIGKILL');
		} else if (process.platform === 'win32') {
			// Keep the parent alive until taskkill has enumerated its descendants.
			// Killing the parent first can orphan a hook that still owns the pipes.
			const killer = Bun.spawn([
				join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/taskkill.exe'),
				'/PID',
				child.pid.toString(),
				'/T',
				'/F',
			], {
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				windowsHide: true,
				timeout: processTimeoutMs,
			});
			const [
				code,
				stdout,
				stderr,
			] = await Promise.all([
				killer.exited,
				new Response(killer.stdout).text(),
				new Response(killer.stderr).text(),
			]);
			// Natural exit may race with taskkill. The exit/EOF barrier below is
			// authoritative; retain taskkill failures if shutdown also fails.
			if (code !== 0) return `taskkill exited with ${code.toString()}:\n${stdout}${stderr}`;
		} else {
			try {
				// This process owns the group created by detached: true above.
				process.kill(-child.pid, 'SIGKILL');
			} catch (error) {
				if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
			}
		}
	};
	let stopping: Promise<void> | undefined;
	const stop = () => stopping ??= (async () => {
		let terminationFailure: string | undefined;
		try {
			terminationFailure = await terminate();
			// Drain inherited pipes before considering teardown complete.
			await waitUntil(
				() => finished,
				'process tree shutdown',
				processTimeoutMs,
			);
		} catch (error) {
			if (child.exitCode === null) child.kill('SIGKILL');
			await Promise.allSettled([stdoutReader.cancel(), stderrReader.cancel()]);
			await completion;
			if (terminationFailure) throw diagnostic(terminationFailure, error);
			throw error;
		}
	})();
	return {
		get output() { return output(); },
		write: async (input: string) => {
			if (!child.stdin) throw diagnostic('Process input is not piped.');
			await child.stdin.write(input);
			await child.stdin.flush();
		},
		waitFor: (pattern: RegExp, timeoutMs = processTimeoutMs) => waitUntil(
			() => {
				pattern.lastIndex = 0;
				return pattern.test(output());
			},
			`output matching ${String(pattern)}`,
			timeoutMs,
		),
		waitForExit: async (timeoutMs = processTimeoutMs) => {
			await waitUntil(
				() => finished,
				'process completion',
				timeoutMs,
			);
			if (readError) throw diagnostic('Failed to read process output.', readError);
			return {
				code: child.exitCode,
				stdout,
				stderr,
			};
		},
		stop,
	};
};

export const runProcess = async (command: string[], options: Parameters<typeof startProcess>[1]) => {
	const child = startProcess(command, options);
	try {
		return await child.waitForExit();
	} finally {
		await child.stop();
	}
};
