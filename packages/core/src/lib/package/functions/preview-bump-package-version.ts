import { noOp } from '@package-pal/util';
import type { BumpPackageVersionOptions } from '../../types/bump-package-version-options.ts';
import {
	PackageFileEditor,
	PackageFileMode,
} from '../types/package-file-editor.ts';
import { bumpPackageVersion } from './bump-package-version.ts';

/** Calculates built-in edits without mutating caller state or invoking hooks. */
export const previewBumpPackageVersion = async (options: BumpPackageVersionOptions) => {
	const editor = new PackageFileEditor(PackageFileMode.Preview);
	const logger = options.config.logger;
	const packages = await bumpPackageVersion({
		...options,
		config: {
			...options.config,
			logger: {
				debug: logger.debug.bind(logger),
				info: noOp,
				warn: logger.warn.bind(logger),
				error: logger.error.bind(logger),
			},
		},
		adapter: options.adapter.createPreview(editor),
		packageGraphs: structuredClone(options.packageGraphs),
	}, false);
	return {
		packages,
		files: await editor.changes(),
		validate: () => editor.validate(),
		skippedHooks: Object.entries(options.config.bump.hooks)
			.filter(([, hook]) => hook !== noOp)
			.map(([name]) => name),
	};
};
