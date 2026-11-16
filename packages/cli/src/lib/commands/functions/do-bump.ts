import { relative } from 'path';
import {
	cancel,
	confirm,
	intro,
	isCancel,
	log,
	note,
	outro,
} from '@clack/prompts';
import {
	bumpPackageVersion,
	previewBumpPackageVersion,
	type BumpPackageVersionOptions,
	type BumpVersionType,
} from '@package-pal/core';
import { assertDefined } from '@package-pal/util';
import { InvalidArgumentError } from '../../output.ts';
import {
	closeTerminalInput,
	getTerminalInput,
} from '../../terminal-input.ts';
import { canUseTerminal } from '../../terminal.ts';
import type { Flags } from '../bump.ts';
import { formatFileChanges } from './format-file-changes.ts';
import { loadWorkspace } from './load-workspace.ts';
import { promptBumpOptions } from './prompt-bump-options.ts';
import { revalidateBumpPreview } from './revalidate-bump-preview.ts';
import { withSpinner } from './with-spinner.ts';

export default async (
	flags: Flags,
	packageName?: string,
	type?: BumpVersionType,
) => {
	const terminal = canUseTerminal(flags);
	const isInteractive = !packageName || !type;
	if (flags.json && (!packageName || !type)) {
		throw new InvalidArgumentError('JSON output requires a package name and bump version type.');
	}
	if (!terminal && isInteractive) {
		throw new InvalidArgumentError(`${flags.dryRun ? 'Dry-run' : 'Bump'} output requires a package name and bump version type when input is not interactive. Use: ppal bump <package> <bump-version>.`);
	}
	const {
		config,
		rootDir,
		adapter,
		packageData,
		packageGraphs,
		comparePackages,
	} = await loadWorkspace(flags);
	const showInfo = terminal && (config.logLevel === 'debug' || config.logLevel === 'info');
	if (showInfo) intro(flags.dryRun ? 'PackagePal · bump preview' : 'PackagePal · bump');
	if (packageName && !packageGraphs.dependencies.has(packageName)) {
		throw new InvalidArgumentError(`Package '${packageName}' not found.`);
	}
	let resolvedCascade = flags.cascade;
	if (isInteractive) {
		const answers = await promptBumpOptions({
			packageName,
			type,
			cascade: resolvedCascade,
			preId: flags.preid ?? config.version.preId,
			packageData,
			packageGraphs,
			rootDir,
		});
		if (!answers) return;
		packageName = answers.packageName;
		type = answers.type;
		resolvedCascade = answers.cascade;
	}
	packageName = assertDefined(packageName);
	type = assertDefined(type);
	const previous = flags.json || flags.dryRun || isInteractive || showInfo
		? new Map(packageData.map(pkg => [pkg.name, pkg.version]))
		: undefined;

	let options: BumpPackageVersionOptions = {
		packageName,
		type,
		preId: flags.preid,
		exact: flags.exact,
		cascade: resolvedCascade,
		config,
		packageGraphs,
		adapter,
	};
	const preview = flags.dryRun || isInteractive
		? await withSpinner(
				showInfo,
				'Calculating version changes',
				() => previewBumpPackageVersion(options),
				result => `${String(result.files.length)} file${result.files.length === 1 ? '' : 's'} would change.`,
			)
		: undefined;
	const serializeChanges = (changedPackages: typeof packageData) => changedPackages.toSorted((a, b) => comparePackages(a.name, b.name)).map(pkg => ({
		name: pkg.name,
		path: relative(rootDir, pkg.path).replaceAll('\\', '/'),
		previousVersion: assertDefined(previous).get(pkg.name) ?? null,
		version: pkg.version ?? null,
	}));
	const summarizeChanges = (packages: ReturnType<typeof serializeChanges>) => packages.map(pkg => (pkg.previousVersion === pkg.version
		? `${pkg.name}: dependency references updated`
		: `${pkg.name}: ${pkg.previousVersion ?? 'no version'} → ${pkg.version ?? 'no version'}`)).join('\n');
	if (flags.dryRun && preview) {
		const files = preview.files.map(file => ({
			...file,
			path: relative(rootDir, file.path).replaceAll('\\', '/'),
		}));
		const packages = serializeChanges(preview.packages);
		if (terminal) {
			note(summarizeChanges(packages), 'Package changes');
			note(formatFileChanges(files), 'File changes');
			if (preview.skippedHooks.length) log.info(`Skipped hooks: ${preview.skippedHooks.join(', ')}.`);
			outro('Dry run complete. No files changed.');
		} else if (!flags.json) process.stdout.write([
			`Dry run · bump ${packageName} ${type}`,
			'',
			formatFileChanges(files),
			'',
			`${String(files.length)} file${files.length === 1 ? '' : 's'} would change.`,
			...(preview.skippedHooks.length ? [`Skipped hooks: ${preview.skippedHooks.join(', ')}.`] : []),
			'',
		].join('\n'));
		return {
			dryRun: true,
			packages,
			files,
			skippedHooks: preview.skippedHooks,
		};
	}
	if (preview) {
		note([
			summarizeChanges(serializeChanges(preview.packages)),
			'',
			...preview.files.map(file => relative(rootDir, file.path).replaceAll('\\', '/')),
			...(preview.skippedHooks.length ? ['', `Configured hooks will run when applying: ${preview.skippedHooks.join(', ')}.`] : []),
		].join('\n'), 'Bump plan');
		const apply = await confirm({
			input: getTerminalInput(),
			message: `Apply changes to ${String(preview.files.length)} file${preview.files.length === 1 ? '' : 's'}?`,
		});
		if (isCancel(apply) || !apply) {
			cancel('Bump cancelled. No files changed.');
			return;
		}
		options = await withSpinner(
			showInfo,
			'Checking bump inputs',
			() => revalidateBumpPreview({
				options,
				packageData,
				rootDir,
				preview,
			}),
			() => 'Bump inputs unchanged.',
		);
	}
	closeTerminalInput();
	if (showInfo) log.step('Applying version changes and running bump hooks...');
	const changedPackages = await bumpPackageVersion(options);
	if (!flags.json && !showInfo) return;
	const packages = serializeChanges(changedPackages);
	if (showInfo) {
		note(summarizeChanges(packages), 'Updated packages');
		outro(`Updated ${String(packages.length)} package${packages.length === 1 ? '' : 's'}.`);
	}
	if (flags.json) return { packages };
};
