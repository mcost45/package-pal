import {
	mkdtempSync,
	rmSync,
} from 'fs';
import {
	join,
	resolve,
	sep,
} from 'path';
import {
	expect,
	test,
} from 'bun:test';
import { readPackagePalConfig } from '@package-pal/core';

test('Delivers logs through the configured logger with its instance state intact', async () => {
	const root = mkdtempSync(join(import.meta.dirname, 'temp-config-'));
	if (!resolve(root).startsWith(resolve(import.meta.dirname) + sep))
		throw new Error('Unexpected fixture path');
	const path = join(root, 'ppal.config.ts');
	await Bun.write(path, `
export const messages = [];
class Logger {
  prefix = 'custom';
  debug() {}
  info(message) { messages.push(this.prefix + ':' + message); }
  warn() {}
  error() {}
}
export default { logLevel: 'silent', logger: new Logger() };
`);
	try {
		const { config } = await readPackagePalConfig({ overrideConfigPath: path });
		config.logger.info('message');
		const { messages } = (await import(path)) as { messages: string[] };
		expect(messages).toEqual(['custom:message']);
	} finally {
		rmSync(root, {
			recursive: true,
			force: true,
		});
	}
});

test('Configuration loads have independent defaults and nested overrides', async () => {
	const root = mkdtempSync(join(import.meta.dirname, 'temp-config-'));
	if (!resolve(root).startsWith(resolve(import.meta.dirname) + sep))
		throw new Error('Unexpected fixture path');
	try {
		const firstPath = join(root, 'first/ppal.config.ts');
		const secondPath = join(root, 'second/ppal.config.ts');
		await Bun.write(firstPath, 'export default { watch: { debounceMs: 123 } };');
		await Bun.write(secondPath, 'export default {};');
		const first = await readPackagePalConfig({ overrideConfigPath: firstPath });
		const second = await readPackagePalConfig({ overrideConfigPath: secondPath });
		expect(first.config.watch.debounceMs).toBe(123);
		expect(second.config.watch.debounceMs).toBe(500);
		first.config.watch.subprocess.partialProcessing = true;
		expect(second.config.watch.subprocess.partialProcessing).toBe(false);
	} finally {
		rmSync(root, {
			recursive: true,
			force: true,
		});
	}
});
