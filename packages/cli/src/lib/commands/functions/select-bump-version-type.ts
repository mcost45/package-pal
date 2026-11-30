import { select } from '@clack/prompts';
import {
	BumpVersionType,
	defaultPackageVersion,
	getBumpedVersion,
	type PackageData,
} from '@package-pal/core';
import { getTerminalInput } from '../../terminal-input.ts';

export const selectBumpVersionType = (pkg: PackageData, preId: string): Promise<BumpVersionType | symbol> => {
	const version = pkg.version ?? defaultPackageVersion;
	return select({
		input: getTerminalInput(),
		message: `Select bump type for ${pkg.name} (${version}${pkg.version === undefined ? ' by default' : ''})`,
		options: Object.entries(BumpVersionType).map(([label, value]) => {
			const nextVersion = getBumpedVersion(
				pkg.versionForBump ?? version,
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
