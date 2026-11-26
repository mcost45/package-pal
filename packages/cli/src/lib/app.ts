import { assertDefined } from '@package-pal/util';
import {
	buildApplication,
	type Application,
	buildRouteMap,
	run,
	version,
	help,
	looseBooleanParser,
	type HelpIntegrationConfiguration,
} from '@stricli/core';
import packageJson from '../../package.json';
import { bump } from './commands/bump.ts';
import { checkCircular } from './commands/check-circular.ts';
import type { CliContext } from './commands/common.ts';
import { forEach } from './commands/for-each.ts';
import { list } from './commands/list.ts';
import { watch } from './commands/watch.ts';
import { getBinaryReleaseVersion } from './install/binary-targets.js';
import {
	CommandCancelledError,
	CommandOutput,
	getErrorExitCode,
	getExitCode,
	InvalidArgumentError,
} from './output.ts';

const root = buildRouteMap({
	routes: {
		watch,
		bump,
		checkCircular,
		forEach,
		list,
	},
	docs: { brief: 'Use PackagePal to manage monorepo dependencies' },
	aliases: { ls: 'list' },
});

const currentVersion = getBinaryReleaseVersion(packageJson.optionalDependencies);
const helpFormatting: HelpIntegrationConfiguration['formatting'] = {
	caseStyle: 'convert-camel-to-kebab',
	useAliasInUsageLine: false,
	onlyRequiredInUsageLine: false,
};
const buildApp = (determineExitCode: typeof getErrorExitCode): Application<CliContext> => buildApplication(
	root,
	{
		name: assertDefined(Object.keys(packageJson.bin)[0]),
		scanner: {
			caseStyle: 'allow-kebab-for-camel',
			allowArgumentEscapeSequence: true,
		},
		determineExitCode,
	},
	{
		help: help({
			brief: 'Print help information and exit',
			alias: 'h',
			defaultForRouteMap: true,
			formatting: helpFormatting,
		}),
		helpAll: help({
			brief: 'Print help information (including hidden commands/flags) and exit',
			alias: 'H',
			hidden: true,
			includeHidden: true,
			formatting: helpFormatting,
		}),
		version: version({
			brief: 'Print version information and exit',
			alias: 'v',
			info: { currentVersion },
		}),
	},
);

const parseJsonFlag = (flag: string) => {
	if (flag === '--json') return true;
	if (flag === '--json=')
		throw new InvalidArgumentError('Invalid value for --json. Expected true or false.');
	return looseBooleanParser(flag.slice('--json='.length));
};

export const init = async () => {
	const args = process.argv.slice(2);
	const escape = args.indexOf('--');
	const flags = escape < 0 ? args : args.slice(0, escape);
	const jsonFlag = flags.findLast(arg => arg === '--json' || arg.startsWith('--json='));
	let json = false;
	if (jsonFlag) {
		try {
			json = parseJsonFlag(jsonFlag);
		} catch {
			json = true;
		}
	}
	const output = new CommandOutput(json);
	const restore = output.redirect();
	let cancellation: CommandCancelledError | undefined;
	const determineExitCode = (error: unknown) => {
		if (error instanceof CommandCancelledError) cancellation = error;
		return getErrorExitCode(error);
	};
	try {
		// Let Stricli validate shared boolean flags even when they precede the route.
		const leading: string[] = [];
		while (args[0] && /^--(?:json|dry-run)(?:=|$)/.test(args[0]))
			leading.push(assertDefined(args.shift()));
		if (args[0] && !args[0].startsWith('-')) args.splice(
			1,
			0,
			...leading,
		);
		else
			for (const flag of leading) {
				if (flag === '--dry-run' || flag.startsWith('--dry-run=')) {
					throw new InvalidArgumentError('--dry-run requires a bump or for-each command.');
				}
				try {
					parseJsonFlag(flag);
				} catch {
					throw new InvalidArgumentError('Invalid value for --json. Expected true or false.');
				}
			}
		await run(
			buildApp(determineExitCode),
			args,
			{
				process: output.process,
				output,
			},
		);
	} catch (error) {
		output.process.stderr.write(error instanceof Error ? error.message : String(error));
		output.process.exitCode = determineExitCode(error);
	}
	// Hooks may set a failure status without throwing.
	const processCode = Number(process.exitCode ?? 0);
	const code = cancellation?.exitCode ?? getExitCode(processCode !== 0 ? processCode : Number(output.process.exitCode ?? 0));
	process.exitCode = code;
	output.emitResult(code);
	// Watchers continue writing events until the process is stopped.
	if (!output.streaming || code) restore();
	if (cancellation) {
		// Cleanup and error reporting run first. Pending reads may hold the event
		// loop open indefinitely, so cancellation must explicitly end the CLI.
		for (const stream of [process.stdout, process.stderr]) {
			await new Promise<void>((resolve) => {
				stream.write('', () => {
					resolve();
				});
			});
		}
		process.exit(code);
	}
};
