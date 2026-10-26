import { join } from 'path';
import {
	afterEach, beforeEach, expect, test,
} from 'bun:test';
import {
	createWorkspace, removeWorkspace, startCli, writePackage,
} from './fixtures.ts';
import { integrationTestTimeoutMs } from './process.ts';

let root: string;
beforeEach(async () => {
	root = createWorkspace();
	await Bun.write(join(root, 'ppal.config.ts'),
		'export default { adapter: "package-json", packages: "*", logLevel: "silent" };');
	await writePackage(
		root, 'App', '1.0.0', { Lib: '*' },
	);
	await writePackage(root, 'Lib');
	await writePackage(root, 'Zed');
});
afterEach(() => removeWorkspace(root));

test.each([{
	searchable: false,
	expected: [
		'App',
		'Lib',
		'Zed',
	],
}, {
	searchable: true,
	expected: [
		'App',
		'Extra',
		'Lib',
		'Zed',
	],
}])(
	'Lists bump choices alphabetically when searchable=$searchable', async ({
		searchable, expected,
	}) => {
		if (searchable) await writePackage(root, 'Extra');
		const cli = startCli(root, ['bump']);
		try {
			await cli.waitFor(/Select a package/);
			await cli.waitFor(/Zed/);
			expect(cli.output.match(/\b(?:App|Extra|Lib|Zed)\b/g)).toEqual([...expected]);
		} finally {
			await cli.stop();
		}
	}, integrationTestTimeoutMs,
);
