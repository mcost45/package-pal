import type { ValueOf } from '@package-pal/util';
import type { PackageData } from './package-data.ts';

export const BumpPhase = {
	Writing: 'Writing',
	PackageHooks: 'PackageHooks',
	ReadyHooks: 'ReadyHooks',
	Completed: 'Completed',
} as const;

export type BumpPhase = ValueOf<typeof BumpPhase>;

/** Files already written remain changed; attempted packages may also have partial adapter edits. */
export class BumpExecutionError extends Error {
	readonly phase: BumpPhase;
	readonly changedPackages: readonly PackageData[];
	readonly attemptedPackages: readonly string[];
	readonly exitCode: number;

	constructor(
		cause: unknown,
		phase: BumpPhase,
		changedPackages: PackageData[],
		attemptedPackages: string[],
	) {
		const message = cause instanceof Error ? cause.message : String(cause);
		super(`${message} Bump failed during ${phase}; ${String(changedPackages.length)} packages updated.`, { cause });
		this.name = 'BumpExecutionError';
		this.phase = phase;
		this.changedPackages = changedPackages;
		this.attemptedPackages = attemptedPackages;
		this.exitCode
			= cause instanceof Error && 'exitCode' in cause && typeof cause.exitCode === 'number'
				? cause.exitCode
				: 1;
	}
}
