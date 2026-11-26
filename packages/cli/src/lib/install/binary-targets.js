/**
 * @param {typeof process.platform} os
 * @param {typeof process.arch} cpu
 */
const binaryTarget = (os, cpu, musl = false) => {
	const id = `${os === 'win32' ? 'windows' : os}-${cpu}${musl ? '-musl' : ''}`;
	const folder = `cli-${id}`;
	return {
		os,
		cpu,
		musl,
		folder,
		packageName: `@package-pal/${folder}`,
		bunTarget: `bun-${id}`,
	};
};

export const binaryTargets = [
	binaryTarget('linux', 'x64'),
	binaryTarget(
		'linux',
		'x64',
		true,
	),
	binaryTarget('linux', 'arm64'),
	binaryTarget(
		'linux',
		'arm64',
		true,
	),
	binaryTarget('darwin', 'arm64'),
	binaryTarget('darwin', 'x64'),
	binaryTarget('win32', 'x64'),
];

/** @param {Record<string, string>} dependencies */
export const getBinaryReleaseVersion = (dependencies) => {
	const expected = new Set(binaryTargets.map(target => target.packageName));
	for (const name of expected) {
		if (!dependencies[name]) throw new Error(`Missing binary package '${name}' in optionalDependencies.`);
	}
	for (const name of Object.keys(dependencies)) {
		if (!expected.has(name)) throw new Error(`Unexpected binary package '${name}' in optionalDependencies.`);
	}
	const versions = new Set(Object.values(dependencies));
	const [version] = versions;
	if (!version || versions.size !== 1) throw new Error('All binary packages must have the same version.');
	return version;
};
