import { join } from 'path';
import {
	afterAll,
	beforeAll,
	expect,
	test,
} from 'bun:test';
import {
	createWorkspace,
	removeWorkspace,
	runCli,
	writePackage,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

const root = createWorkspace();
beforeAll(async () => {
	await Bun.write(join(root, 'ppal.config.ts'), 'export default { adapter: "package-json", packages: "pkg" };');
	await writePackage(root, 'pkg');
});
afterAll(() => removeWorkspace(root));

test.concurrent(
	'Rejects malformed concurrency with an actionable CLI error',
	async () => {
		const {
			code,
			stderr,
			stdout,
		} = await runCli(root, [
			'for-each',
			'--concurrency',
			'abc',
			'echo SHOULD_NOT_RUN',
		]);
		expect(code).toBe(2);
		expect(stderr).toContain('Concurrency must be a positive integer.');
		expect(stdout).not.toContain('SHOULD_NOT_RUN');
	},
	integrationTestTimeoutMs,
);

test.concurrent.each([
	7,
	130,
	137,
	143,
])(
	'Preserves command exit %s as the CLI exit code',
	async (exitCode) => {
		const {
			code,
			stderr,
		} = await runCli(root, ['for-each', 'exit ' + exitCode.toString()]);
		expect(code).toBe(exitCode);
		expect(stderr).toContain('failed with exit code ' + exitCode.toString());
	},
	integrationTestTimeoutMs,
);
