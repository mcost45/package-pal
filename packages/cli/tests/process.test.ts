import {
	existsSync,
	rmSync,
} from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import {
	expect,
	test,
} from 'bun:test';
import {
	createWorkspace,
	removeWorkspace,
} from './fixtures.ts';
import {
	integrationTestTimeoutMs,
	startProcess,
} from './process.ts';

test.concurrent(
	'Keeps captured output plain when the parent forces terminal colors',
	async () => {
		const child = startProcess([
			process.execPath,
			'-e',
			`
import { runProcess } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'process.ts')).href)};
const result = await runProcess([
  process.execPath, '-e',
  'import { styleText } from "util"; console.log(styleText("cyan", "PLAIN_STDOUT")); console.error(styleText("red", "PLAIN_STDERR"));',
], { cwd: process.cwd() });
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code ?? 1;
`,
		], {
			cwd: import.meta.dirname,
			env: {
				FORCE_COLOR: '1',
				NO_COLOR: undefined,
			},
		});
		try {
			const result = await child.waitForExit();
			expect(result.code).toBe(0);
			expect(result.stdout).toBe('PLAIN_STDOUT\n');
			expect(result.stderr).toBe('PLAIN_STDERR\n');
		} finally {
			await child.stop();
		}
	},
	integrationTestTimeoutMs,
);

test.concurrent(
	'Stops descendants before removing their working directory',
	async () => {
		const root = createWorkspace();
		const lockedFile = join(root, 'locked.txt');
		await Bun.write(lockedFile, 'fixture');
		// A detached Windows child survives a parent-only kill. It remains a
		// descendant that process-tree shutdown must terminate explicitly.
		const descendantCommand = [
			process.execPath,
			'-e',
			'setInterval(() => {}, 2 ** 30); console.log("DESCENDANT_READY:" + process.pid);',
		];
		const child = startProcess([
			process.execPath,
			'-e',
			`
const descendant = Bun.spawn(${JSON.stringify(descendantCommand)}, {
  cwd: process.cwd(), stdin: 'ignore', stdout: 'inherit', stderr: 'inherit',
  detached: process.platform === 'win32',
});
await descendant.exited;
`,
		], { cwd: root });
		let descendantPid: number | undefined;
		const terminateLeakedDescendant = () => {
			if (descendantPid === undefined) return;
			try {
				process.kill(descendantPid, 'SIGKILL');
			} catch (error) {
				if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
			}
		};
		try {
			await child.waitFor(/DESCENDANT_READY:\d+\r?\n/);
			const match = /DESCENDANT_READY:(\d+)/.exec(child.output);
			if (!match?.[1]) throw new Error('Expected the fixture descendant PID');
			descendantPid = Number(match[1]);
			if (process.platform === 'win32') {
				let removalError: unknown;
				try {
					rmSync(root, {
						recursive: true,
						force: true,
					});
				} catch (error) {
					removalError = error;
				}
				if (!(removalError instanceof Error && 'code' in removalError)) throw new Error('Expected the live descendant to hold its workspace open');
				expect(['EBUSY', 'EPERM']).toContain(String(removalError.code));
			}
			await child.stop();
			await removeWorkspace(root);
			descendantPid = undefined;
			expect(existsSync(root)).toBe(false);
		} finally {
			// If tree cleanup regresses, still terminate this fixture's known child.
			terminateLeakedDescendant();
			try {
				await child.stop();
			} finally {
				await removeWorkspace(root);
			}
		}
	},
	integrationTestTimeoutMs,
);

test.concurrent(
	'Captures both pipes and a final readiness marker from a short-lived process',
	async () => {
		const child = startProcess([
			process.execPath,
			'-e',
			`
console.log('x'.repeat(256 * 1024));
console.error('FINAL_DIAGNOSTIC');
console.log('FINAL_READY');
`,
		], { cwd: import.meta.dirname });
		try {
			await child.waitFor(/FINAL_READY\n/);
			const result = await child.waitForExit();
			expect(result.code).toBe(0);
			expect(result.stdout.endsWith('FINAL_READY\n')).toBe(true);
			expect(result.stderr).toContain('FINAL_DIAGNOSTIC');
		} finally {
			await child.stop();
		}
	},
	integrationTestTimeoutMs,
);

test.concurrent(
	'Reports a missing marker with the output of the process that exited',
	async () => {
		const child = startProcess([
			process.execPath,
			'-e',
			'console.log("ACTUAL_OUTPUT");',
		], { cwd: import.meta.dirname });
		try {
			const error: unknown = await child.waitFor(/MISSING_MARKER/).catch((error: unknown) => error);
			if (!(error instanceof Error)) throw new Error('Expected a missing-marker error');
			expect(error.message).toContain('Process exited before output matching /MISSING_MARKER/');
			expect(error.message).toContain('ACTUAL_OUTPUT');
		} finally {
			await child.stop();
		}
	},
	integrationTestTimeoutMs,
);

test.concurrent(
	'Reports a deadline failure explicitly and allows the process to be cleaned up',
	async () => {
	// Keep the fixture alive; no assertion depends on when this interval fires.
		const child = startProcess([
			process.execPath,
			'-e',
			'setInterval(() => {}, 2 ** 30); console.log("READY");',
		], { cwd: import.meta.dirname });
		try {
			await child.waitFor(/READY\n/);
			const error: unknown = await child.waitForExit(0).catch((error: unknown) => error);
			if (!(error instanceof Error)) throw new Error('Expected a process deadline error');
			expect(error.message).toContain('Timed out after 0ms waiting for process completion.');
			expect(error.message).toContain('READY');
		} finally {
			await child.stop();
		}
		const result = await child.waitForExit();
		expect(result.code).not.toBe(0);
	},
	integrationTestTimeoutMs,
);
