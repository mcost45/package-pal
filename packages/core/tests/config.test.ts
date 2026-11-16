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

const withConfigFile = async (content: string, run: (path: string) => Promise<void>) => {
	const directory = mkdtempSync(join(import.meta.dirname, 'temp-config-'));
	if (!resolve(directory).startsWith(resolve(import.meta.dirname) + sep)) throw new Error('Unexpected fixture path');
	try {
		const path = join(directory, 'ppal.config.ts');
		await Bun.write(path, content);
		await run(path);
	} finally {
		rmSync(directory, {
			recursive: true,
			force: true,
		});
	}
};

test('Loading config preserves supplied hooks without invoking them and retains only supported extra fields', () => withConfigFile(`
export const hook = () => { throw new Error('Loading must not invoke hooks'); };
export default {
  logLevel: 'silent',
  version: { preId: 'beta', extra: true },
  bump: { extra: 'bump', hooks: { onProcessPackage: hook, extra: true } },
  watch: {
    extra: 'watch', hooks: { onInit: hook },
    subprocess: { concurrency: 2, extra: true },
  },
  extra: true,
};
`, async (path) => {
	const { config } = await readPackagePalConfig({ overrideConfigPath: path });
	const { hook } = await import(path) as { hook: () => never };
	expect(config.bump.hooks.onProcessPackage).toBe(hook);
	expect(config.watch.hooks.onInit).toBe(hook);
	expect(config).not.toHaveProperty('extra');
	expect(config.version).not.toHaveProperty('extra');
	expect(config.bump).toHaveProperty('extra', 'bump');
	expect(config.watch).toHaveProperty('extra', 'watch');
	expect(config.bump.hooks).not.toHaveProperty('extra');
	expect(config.watch.subprocess).not.toHaveProperty('extra');
}));

test.each([
	null,
	false,
	123,
	'echo hello',
	{},
])('Loading config rejects a non-function initialization hook (%j)', invalidHook => withConfigFile(`
export default ${JSON.stringify({
	logLevel: 'silent',
	watch: { hooks: { onInit: invalidHook } },
})};
`, async (path) => {
	const failure: unknown = await readPackagePalConfig({ overrideConfigPath: path }).catch((error: unknown) => error);
	expect(failure).toMatchObject({issues: [{
		path: [
			'watch',
			'hooks',
			'onInit',
		],
		message: 'Expected a function',
	}]});
}));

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
