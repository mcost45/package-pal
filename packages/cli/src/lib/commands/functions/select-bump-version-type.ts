import { select } from '@clack/prompts';
import {
	BumpVersionType,
	getBumpedVersion,
	type PackageData,
} from '@package-pal/core';
import { getTerminalInput } from '../../terminal-input.ts';

export const selectBumpVersionType = (pkg: PackageData, preId: string): Promise<BumpVersionType | symbol> => {
	const version = pkg.version ?? '1.0.0';
	return select({
		input: getTerminalInput(),
		message: `Select bump type for ${pkg.name} (${pkg.version ?? '1.0.0 by default'})`,
		options: Object.entries(BumpVersionType).map(([label, value]) => {
			const nextVersion = getBumpedVersion(
				version,
				value,
				preId,
			);
			return {
				label,
				value,
				hint: nextVersion ? `${version} → ${nextVersion}` : 'Invalid version',
			};
		}),
	});
};
