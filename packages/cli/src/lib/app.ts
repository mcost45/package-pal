import { assertDefined } from '@package-pal/util';
import {
	type CommandContext,
	buildApplication,
	type Application,
	buildRouteMap,
	run,
	type StricliProcess,
	version,
	help,
	type HelpIntegrationConfiguration,
} from '@stricli/core';
import packageJson from '../../package.json';
import { bump } from './commands/bump.ts';
import { checkCircular } from './commands/check-circular.ts';
import { forEach } from './commands/for-each.ts';
import { list } from './commands/list.ts';
import { watch } from './commands/watch.ts';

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

const currentVersion = assertDefined(Object.values(packageJson.optionalDependencies)[0]);
const helpFormatting: HelpIntegrationConfiguration['formatting'] = {
	caseStyle: 'convert-camel-to-kebab',
	useAliasInUsageLine: false,
	onlyRequiredInUsageLine: false,
};
const app: Application<CommandContext> = buildApplication(
	root,
	{
		name: assertDefined(Object.keys(packageJson.bin)[0]),
		scanner: { caseStyle: 'allow-kebab-for-camel' },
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

export const init = () => {
	return run(
		app, process.argv.slice(2), { process: process as StricliProcess },
	);
};
