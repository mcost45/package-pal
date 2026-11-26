import type { BumpPackage } from './bump-package-callback-props.ts';

/** Ready hooks run after all bump groups finish. Package-specific `PP_*` variables are only set for package hooks. */
export interface BumpPackagesReadyCallbackProps {
	/** Completed bumps by package name. */
	totalBumps: Map<string, BumpPackage>;
	/** Package names grouped by execution order. */
	totalBumpOrder: string[][];
}
