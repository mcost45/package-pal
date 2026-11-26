import { inc } from 'semver';
import type { BumpVersionType } from '../../types/bump-version-type.ts';

export const defaultPackageVersion = '1.0.0';

export const getBumpedVersion = (
	version: string,
	type: BumpVersionType,
	preId?: string,
) => inc(
	version,
	type,
	undefined,
	preId,
);
