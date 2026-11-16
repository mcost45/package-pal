import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'fs';
import {
	dirname,
	join,
	resolve,
	sep,
} from 'path';
import { assertDefined } from '@package-pal/util';
import { $ } from 'bun';
import {
	expect,
	test,
} from 'bun:test';
import ts from 'typescript';

// Build in a copy so parallel runtime tests and the checkout's dist files stay independent.
test('Packed config types retain public documentation and callback signatures', async () => {
	const root = resolve(import.meta.dirname, '../../..');
	const cache = join(root, '.cache');
	mkdirSync(cache, { recursive: true });
	const fixture = mkdtempSync(join(cache, 'config-publication-'));
	if (!resolve(fixture).startsWith(cache + sep)) throw new Error('Unexpected fixture path');
	try {
		const workspace = join(fixture, 'workspace');
		const copy = (path: string) => {
			const destination = join(workspace, path);
			mkdirSync(dirname(destination), { recursive: true });
			cpSync(
				join(root, path),
				destination,
				{ recursive: true },
			);
		};
		const linkDependencies = (path: string) => {
			symlinkSync(
				join(root, path),
				join(workspace, path),
				'junction',
			);
		};
		for (const path of [
			'package.json',
			'tsconfig.base.json',
			'scripts',
		]) copy(path);
		linkDependencies('node_modules');
		for (const name of ['util', 'core']) {
			for (const path of [
				'package.json',
				'tsconfig.lib.json',
				'src/index.ts',
				'src/lib',
			]) copy(`packages/${name}/${path}`);
			linkDependencies(`packages/${name}/node_modules`);
		}

		const consumerDirectory = join(workspace, 'packages/core/consumer');
		mkdirSync(consumerDirectory, { recursive: true });
		writeFileSync(join(consumerDirectory, 'package.json'), JSON.stringify({
			private: true,
			type: 'module',
		}));
		for (const name of ['util', 'core']) {
			await $`${process.execPath} run build ${name}`.cwd(workspace).quiet();
			const archive = join(fixture, name + '.tgz');
			await $`${process.execPath} pm pack --ignore-scripts --filename ${archive}`.cwd(join(workspace, `dist/${name}`)).quiet();
			const installed = join(consumerDirectory, `node_modules/@package-pal/${name}`);
			mkdirSync(installed, { recursive: true });
			await $`tar -xzf ${archive} -C ${installed} --strip-components=1`.quiet();
		}

		const consumerPath = join(consumerDirectory, 'consumer.ts');
		writeFileSync(consumerPath, `
import type { Config, LogLevel } from '@package-pal/core';

const level: LogLevel = 'debug';
const config: Config = {
  logLevel: level,
  adapter: undefined,
  packages: undefined,
  version: { preId: undefined, exact: undefined },
  bump: {
    ignore: undefined,
    subprocess: { concurrency: undefined },
    hooks: {
      onBeforeProcessPackage: () => {},
      onProcessPackage: ({ name, version }) => name + version,
      onAfterProcessPackage: ({ name }) => Promise.resolve(name),
    },
  },
  watch: {
    debounceMs: undefined,
    ignore: undefined,
    subprocess: undefined,
    hooks: {
      onInit: async () => { await Promise.resolve(); },
      onProcessPackage: ({ name, signal }) => signal.aborted ? undefined : name,
      onPackagesReady: ({ totalProcessOrder }) => totalProcessOrder.flat().join(','),
    },
  },
};
const optionalSections: Config = { logger: undefined, bump: undefined, watch: undefined };
// @ts-expect-error Config preserves top-level readonly properties.
config.logLevel = 'silent';
// @ts-expect-error A supplied logger must implement Logger.
const invalidLogger: Config = { logger: { info() {} } };
// @ts-expect-error A supplied bump section must be an object.
const invalidBump: Config = { bump: 123 };
// @ts-expect-error A supplied hook must be a function.
const invalidHooks: Config = { watch: { hooks: { onInit: 'echo hello' } } };
// @ts-expect-error Callback parameters retain their specific types.
const invalidCallback: Config = { watch: { hooks: { onProcessPackage: ({ previousVersion }) => previousVersion } } };
// @ts-expect-error Unknown adapters are rejected.
const invalidAdapter: Config = { adapter: 'unknown' };
`);
		// No paths overrides: resolve the public package export from the extracted tarball.
		const published = ts.createProgram([consumerPath], {
			strict: true,
			exactOptionalPropertyTypes: true,
			noUncheckedIndexedAccess: true,
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.Preserve,
			moduleResolution: ts.ModuleResolutionKind.Bundler,
			types: ['bun'],
			skipLibCheck: true,
			noEmit: true,
		});
		expect(ts.getPreEmitDiagnostics(published).map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))).toEqual([]);
		const checker = published.getTypeChecker();
		const consumerFile = assertDefined(published.getSourceFile(consumerPath));
		const packageImport = assertDefined(consumerFile.statements.find(ts.isImportDeclaration));
		const packageSymbol = assertDefined(checker.getSymbolAtLocation(packageImport.moduleSpecifier));
		const installedCore = join(consumerDirectory, 'node_modules/@package-pal/core');
		expect(packageSymbol.declarations?.every(declaration => declaration.getSourceFile().isDeclarationFile
			&& resolve(declaration.getSourceFile().fileName).startsWith(installedCore + sep))).toBe(true);

		const configPath = join(root, 'packages/core/tsconfig.lib.json');
		const config = ts.readConfigFile(configPath, path => ts.sys.readFile(path));
		const parsed = ts.parseJsonConfigFileContent(
			config.config as object,
			ts.sys,
			dirname(configPath),
		);
		const source = ts.createProgram(parsed.fileNames, parsed.options);
		const sourceChecker = source.getTypeChecker();
		const sourceEntry = assertDefined(source.getSourceFile(join(root, 'packages/core/src/index.ts')));
		const exportedConfig = (typeChecker: ts.TypeChecker, module: ts.Symbol) => {
			const symbol = assertDefined(typeChecker.getExportsOfModule(module).find(symbol => symbol.name === 'Config'));
			return typeChecker.getDeclaredTypeOfSymbol(symbol.flags & ts.SymbolFlags.Alias ? typeChecker.getAliasedSymbol(symbol) : symbol);
		};
		const normalizeText = (text: string) => text.replaceAll('\r\n', '\n');
		const tags = (symbol: ts.Symbol, typeChecker: ts.TypeChecker) => symbol.getJsDocTags(typeChecker)
			.map(tag => ({
				name: tag.name,
				text: normalizeText(ts.displayPartsToString(tag.text)),
			}));
		// Compare public types, independent of helper names, source declarations, or inline shapes.
		const verifyDocs = (sourceType: ts.Type, publishedType: ts.Type, path: string) => {
			for (const sourceProperty of sourceChecker.getPropertiesOfType(sourceType)) {
				const documentation = normalizeText(ts.displayPartsToString(sourceProperty.getDocumentationComment(sourceChecker)));
				if (!documentation) continue;
				const propertyPath = path + '.' + sourceProperty.name;
				const property = checker.getPropertyOfType(publishedType, sourceProperty.name);
				if (!property) throw new Error(propertyPath + ' is missing from the packed package');
				expect(normalizeText(ts.displayPartsToString(property.getDocumentationComment(checker))), propertyPath).toBe(documentation);
				expect(tags(property, checker), propertyPath).toEqual(tags(sourceProperty, sourceChecker));
				const nested = sourceChecker.getNonNullableType(sourceChecker.getTypeOfSymbolAtLocation(sourceProperty, sourceEntry));
				if (nested.flags & ts.TypeFlags.Object && !nested.getCallSignatures().length && !nested.getNumberIndexType()) {
					verifyDocs(
						nested,
						checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(property, consumerFile)),
						propertyPath,
					);
				}
			}
		};
		verifyDocs(
			exportedConfig(sourceChecker, assertDefined(sourceChecker.getSymbolAtLocation(sourceEntry))),
			exportedConfig(checker, packageSymbol),
			'Config',
		);
	} finally {
		rmSync(fixture, {
			recursive: true,
			force: true,
		});
	}
}, 30_000);
