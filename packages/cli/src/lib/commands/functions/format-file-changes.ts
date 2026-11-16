import { styleText } from 'util';
import type { PackageFileChange } from '@package-pal/core';
import {
	createPatch,
	OMIT_HEADERS,
} from 'diff';

const previewContent = (path: string, content: string): string => {
	if (path.endsWith('.json')) {
		try {
			content = JSON.stringify(
				JSON.parse(content) as unknown,
				null,
				2,
			);
		} catch {
			// Display source text if this is not a standard JSON manifest.
		}
	}
	return content;
};

const formatLine = (line: string): string => {
	const color = line.startsWith('+')
		? 'green'
		: line.startsWith('-')
			? 'red'
			: line.startsWith('@@') ? 'cyan' : 'dim';
	return styleText(color, `  ${line}`);
};

/** Compact unified hunks; bound comparisons so large rewrites cannot stall previews. */
export const formatFileChanges = (files: readonly PackageFileChange[]): string => files.map((file) => {
	const patch = createPatch(
		file.path,
		previewContent(file.path, file.previousContent),
		previewContent(file.path, file.content),
		undefined,
		undefined,
		{
			context: 1,
			stripTrailingCr: true,
			timeout: 100,
			headerOptions: OMIT_HEADERS,
		},
	);
	const diff = patch === undefined
		? styleText('dim', '  Diff too large to display. Use --json to inspect the full contents.')
		: patch.trim() === ''
			? styleText('dim', '  Formatting changes only.')
			: patch.replace(/\n$/, '').split('\n')
					.map(formatLine)
					.join('\n');
	return [styleText('bold', file.path), diff].join('\n');
}).join('\n\n');
