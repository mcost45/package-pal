import {
	dirname,
	relative,
} from 'path';
import {
	forEachPackage,
	getPackageExecutionGroups,
} from '@package-pal/core';
import { assertDefined } from '@package-pal/util';
import { closeTerminalInput } from '../../terminal-input.ts';
import type { Flags } from '../for-each.ts';
import { loadWorkspace } from './load-workspace.ts';

export default async (flags: Flags, rawCommand: string) => {
	const {
		config,
		rootDir,
		packageData,
		packageGraphs,
		packageOrder,
	} = await loadWorkspace(flags);
	closeTerminalInput();
	if (flags.dryRun) {
		const groups = getPackageExecutionGroups(packageOrder, flags.topological).map(group => group.map((name) => {
			const pkg = assertDefined(packageGraphs.dependencies.get(name)).packageData;
			return {
				name,
				cwd: relative(rootDir, dirname(pkg.path)).replaceAll('\\', '/') || '.',
				env: {
					PP_PACKAGE_NAME: name,
					PP_PACKAGE_DIR: pkg.dir,
				},
			};
		}));
		if (!flags.json) process.stdout.write([
			`Dry run · ${rawCommand}`,
			`${flags.topological ? 'Topological order' : 'Unordered'} · concurrency ${String(flags.concurrency ?? 'unlimited')}`,
			...groups.flatMap((group, index) => [
				'',
				`Group ${String(index + 1)}`,
				...group.map(pkg => `  ${pkg.name}  ${pkg.cwd}`),
			]),
			'',
			`${String(packageData.length)} command${packageData.length === 1 ? '' : 's'} would run.`,
			'',
		].join('\n'));
		return {
			dryRun: true,
			command: rawCommand,
			packages: packageData.map(pkg => pkg.name),
			topological: flags.topological,
			concurrency: flags.concurrency ?? null,
			groups,
		};
	}

	await forEachPackage({
		packageGraphs,
		packageOrder,
		getCommand: () => rawCommand,
		concurrency: flags.concurrency,
		topological: flags.topological,
		config,
	});
	return {
		command: rawCommand,
		packages: packageData.map(pkg => pkg.name),
	};
};
