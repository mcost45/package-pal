import { inc } from 'semver';
import type { BumpVersionType } from '../../types/bump-version-type.ts';

/** The version calculation shared by bump planning and interactive previews. */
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
