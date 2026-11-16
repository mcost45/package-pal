import type {
	BaseArgs,
	CommandBuilderArguments,
	CommandContext,
	TypedCommandFlagParameters,
} from '@stricli/core';
import { buildCommand } from '@stricli/core';
import { CommandCancelledError } from '../output.ts';
import type { CommandOutput } from '../output.ts';

export interface CommonFlags {
	config?: string;
	json?: boolean;
}

export interface DryRunFlags extends CommonFlags { dryRun?: boolean }

export const dryRunParameters: TypedCommandFlagParameters<Readonly<Pick<DryRunFlags, 'dryRun'>>, CliContext> = {flags: {dryRun: {
	kind: 'boolean',
	brief: 'Preview the work without writing files, invoking hooks, or running commands',
	optional: true,
	withNegated: false,
}}};

export interface CliContext extends CommandContext { output: CommandOutput }

export const buildCliCommand = <const FLAGS extends Readonly<Partial<Record<keyof FLAGS, unknown>>>, const ARGS extends BaseArgs = []>(
	options: Omit<CommandBuilderArguments<FLAGS, ARGS, CliContext>, 'loader' | 'func'> & { loader: () => Promise<{ default: (
		this: CliContext,
		flags: FLAGS,
		...args: ARGS
	) => Promise<unknown>; }>; },
) => buildCommand<FLAGS, ARGS, CliContext>({
	...options,
	loader: async () => {
		const { default: command } = await options.loader();
		return async function (flags, ...args) {
			try {
				this.output.data = await command.call(
					this,
					flags,
					...args,
				) ?? this.output.data;
			} catch (error) {
				// Expected cancellation uses Stricli's concise error-result path.
				if (error instanceof CommandCancelledError) return error;
				throw error;
			}
		};
	},
});

export const commonParameters: TypedCommandFlagParameters<Readonly<CommonFlags>, CliContext> = {flags: {
	json: {
		kind: 'boolean',
		brief: 'Print structured JSON output',
		optional: true,
		withNegated: false,
	},
	config: {
		kind: 'parsed',
		parse: String,
		brief: 'Override config file path',
		optional: true,
		placeholder: 'path',
	},
}};
