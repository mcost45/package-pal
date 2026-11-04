export interface PackageData {
	/** Adapter-owned, structured-cloneable edit metadata belonging to this scan result. */
	adapterData?: unknown;
	rawContent: string;
	name: string;
	path: string;
	dir: string;
	version?: string | undefined;
	localDependencies?: string[];
	dependencies?: Record<string, string> | undefined;
	peerDependencies?: Record<string, string> | undefined;
	devDependencies?: Record<string, string> | undefined;
	optionalDependencies?: Record<string, string> | undefined;
}
