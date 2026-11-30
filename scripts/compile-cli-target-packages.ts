import {
	mkdirSync,
	rmSync,
} from 'fs';
import {
	writeFile,
	chmod,
} from 'fs/promises';
import { join } from 'path';
import { $ } from 'bun';
import cliPackageJson from '../packages/cli/package.json';
import {
	binaryTargets,
	getBinaryReleaseVersion,
} from '../packages/cli/src/lib/install/binary-targets.js';
import { assertDefined } from '@package-pal/util';

const version = getBinaryReleaseVersion(cliPackageJson.optionalDependencies);

const entry = './packages/cli/src/index.ts';
const outDir = './dist';
const name = assertDefined(Object.keys(cliPackageJson.bin)[0]);
const license = cliPackageJson.license;
const bunVersion = Bun.version;

await $`${process.execPath} run build:msbuild-host`;
await Promise.all(binaryTargets.map(async ({
	bunTarget,
	folder,
	packageName,
	os,
	cpu,
}) => {
	const dirPath = join(outDir, folder);
	const binDirPath = join(dirPath, 'bin');
	const ext = os === 'win32' ? '.exe' : '';
	const filename = name + ext;
	const binOutPath = join(binDirPath, filename);
	const packagePath = join(dirPath, 'package.json');

	rmSync(dirPath, {
		recursive: true,
		force: true,
	});
	mkdirSync(binDirPath, { recursive: true });

	console.log(`Building ${bunTarget} → ${binOutPath}.`);
	const buildExecutable = $`bun build ${entry} --compile --target=${bunTarget} --outfile=${binOutPath} --minify --sourcemap --bytecode --no-compile-autoload-dotenv --no-compile-autoload-bunfig`;

	const packageContent = {
		name: packageName,
		version,
		description: `PackagePal CLI for ${os} ${cpu}.`,
		license,
		os: [os],
		cpu: [cpu],
		files: [`bin/${filename}`],
		sideEffects: false,
		bunVersion,
	};

	console.log(`Writing ${packagePath}.`);
	const writePackage = writeFile(packagePath, JSON.stringify(
		packageContent,
		null,
		2,
	));

	await Promise.all([buildExecutable, writePackage]);
	await chmod(binOutPath, 0o755);
}));
