import {
	isCancel,
	select,
} from '@clack/prompts';
import { BumpVersionType } from '@package-pal/core';
import { getTerminalInput } from '../../terminal-input.ts';

export const selectCascadeBumpVersionType = async (): Promise<BumpVersionType | symbol | undefined> => {
	const cascadeType = await select<BumpVersionType | 'none'>({
		input: getTerminalInput(),
		message: 'Select cascade bump type for dependents (optional)',
		options: [{
			label: 'None (do not cascade bump)',
			value: 'none',
			hint: 'Update dependency references only',
		}, ...Object.entries(BumpVersionType).map(([label, value]) => ({
			label,
			value,
		}))],
	});

	return isCancel(cascadeType) ? cascadeType : cascadeType === 'none' ? undefined : cascadeType;
};
