import { join } from 'path';
import {
	afterAll, beforeAll, expect, test,
} from 'bun:test';
import {
	createWorkspace, removeWorkspace, runCli, writePackage,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

const root = createWorkspace();
beforeAll(async () => {
	await Bun.write(join(root, 'ppal.config.ts'), 'export default { adapter: "package-json", packages: "pkg" };');
	await writePackage(root, 'pkg');
});
afterAll(() => removeWorkspace(root));

test(
	'Rejects malformed concurrency with an actionable CLI error', async () => {
		const {
			code, stderr, stdout,
		} = await runCli(root, [
			'for-each',
			'--concurrency',
			'abc',
			'echo SHOULD_NOT_RUN',
		]);
		expect(code).not.toBe(0);
		expect(stderr).toContain('Concurrency must be a positive integer.');
		expect(stdout).not.toContain('SHOULD_NOT_RUN');
	}, integrationTestTimeoutMs,
);

test.each([
	130,
	137,
	143,
])(
	'Reports command exit %s as a CLI failure', async (exitCode) => {
		const {
			code, stderr,
		} = await runCli(root, ['for-each', 'exit ' + exitCode.toString()]);
		expect(code).not.toBe(0);
		expect(stderr).toContain('failed with exit code ' + exitCode.toString());
	}, integrationTestTimeoutMs,
);
