import type { ValueOf } from '@package-pal/util';

export const PackageVersionSourceType = {
	Property: 'Property',
	Reference: 'Reference',
	Unresolved: 'Unresolved',
} as const;

export type PackageVersionSourceType = ValueOf<typeof PackageVersionSourceType>;
