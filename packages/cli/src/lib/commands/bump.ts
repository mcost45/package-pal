import {
	BumpVersionType,
	type BumpVersionType as BumpVersionTypeValue,
} from '@package-pal/core';
import {
	type DryRunFlags,
	buildCliCommand,
	commonParameters,
	dryRunParameters,
} from './common.ts';

export interface Flags extends DryRunFlags {
	preid?: string;
	exact?: boolean;
	cascade?: BumpVersionTypeValue;
}

const parseBumpVersionType = (value: string): BumpVersionTypeValue => {
	if (Object.values(BumpVersionType).includes(value as BumpVersionTypeValue)) {
		return value as BumpVersionTypeValue;
	}

	throw new Error(`Invalid bump version type '${value}'. Expected one of: ${Object.values(BumpVersionType).join(', ')}.`);
};

export const bump = buildCliCommand<Flags, [string?, BumpVersionTypeValue?]>({
	loader: () => import('./functions/do-bump.ts'),
	parameters: {
		flags: {
			...commonParameters.flags,
			...dryRunParameters.flags,
			preid: {
				kind: 'parsed',
				parse: String,
				brief: 'Pre-release identifier to use when bumping versions',
				optional: true,
			},
			exact: {
				kind: 'boolean',
				brief: 'Pin version-based references to the bumped package. File, catalog and alias references keep their source.',
				optional: true,
			},
			cascade: {
				kind: 'parsed',
				placeholder: 'bump version',
				brief: 'Cascades the bump down to dependents with the specified bump version type',
				parse: parseBumpVersionType,
				optional: true,
			},
		},
		positional: {
			kind: 'tuple',
			parameters: [{
				placeholder: 'package',
				brief: 'Package name',
				parse: String,
				optional: true,
			}, {
				placeholder: 'bump version',
				brief: 'Bump version type',
				parse: parseBumpVersionType,
				optional: true,
			}],
		},
	},
	docs: { brief: 'Bump a package version and update references in its dependents' },
});
