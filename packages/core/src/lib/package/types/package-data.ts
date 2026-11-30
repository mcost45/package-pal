export interface PackageData {
	/** Adapter-owned, structured-cloneable edit metadata belonging to this scan result. */
	adapterData?: unknown;
	rawContent: string;
	name: string;
	path: string;
	dir: string;
	version?: string | undefined;
	/** Three-component input for version increments when the ecosystem accepts other spellings. */
	versionForBump?: string;
	localDependencies?: string[];
	dependencies?: Record<string, string> | undefined;
	peerDependencies?: Record<string, string> | undefined;
	devDependencies?: Record<string, string> | undefined;
	optionalDependencies?: Record<string, string> | undefined;
}
