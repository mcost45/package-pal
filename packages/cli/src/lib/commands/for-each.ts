import {
	type DryRunFlags,
	buildCliCommand,
	commonParameters,
	dryRunParameters,
} from './common.ts';

export interface Flags extends DryRunFlags {
	concurrency?: number;
	topological: boolean;
}

export const forEach = buildCliCommand<Flags, [string]>({
	loader: () => import('./functions/do-for-each.ts'),
	parameters: {
		flags: {
			...commonParameters.flags,
			...dryRunParameters.flags,
			concurrency: {
				kind: 'parsed',
				parse: (value) => {
					const concurrency = Number(value);
					if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
						throw new Error('Concurrency must be a positive integer.');
					}
					return concurrency;
				},
				brief: 'Limits concurrency of parallel commands',
				optional: true,
			},
			topological: {
				kind: 'boolean',
				brief: 'Run in topological order',
				default: true,
			},
		},
		positional: {
			kind: 'tuple',
			parameters: [{
				placeholder: 'cmd',
				brief: 'Command',
				parse: String,
			}],
		},
	},
	docs: { brief: 'Run a command for each package ordered, with environment variables PP_PACKAGE_NAME and PP_PACKAGE_DIR available' },
});
