import { relative } from 'path';
import {
	autocomplete,
	select,
} from '@clack/prompts';
import type { PackageData } from '@package-pal/core';
import { getTerminalInput } from '../../terminal-input.ts';

const minOptionsForSearch = 4;

export const selectPackage = (packageData: PackageData[], rootDir: string): Promise<string | symbol> => {
	const message = 'Select a package';
	const options = packageData.map(({
		name,
		version,
		path,
	}) => ({
		label: name,
		value: name,
		hint: `${version ?? 'no version'} · ${relative(rootDir, path).replaceAll('\\', '/')}`,
	})).sort((a, b) => a.label.localeCompare(b.label));

	return packageData.length >= minOptionsForSearch
		? autocomplete({
				input: getTerminalInput(),
				message,
				options,
				placeholder: 'Type to search packages...',
				maxItems: 8,
			})
		: select({
				input: getTerminalInput(),
				message,
				options,
			});
};
