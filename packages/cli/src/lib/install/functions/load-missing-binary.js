import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
} from 'fs';
import { get } from 'https';
import {
	join,
	resolve,
} from 'path';
import { pipeline } from 'stream/promises';
import { x } from 'tar';
import packageJson from '../../../../package.json' with { type: 'json' };
import { removeStagingDirectory } from './remove-staging-directory.js';
import { validateBinaryVersion } from './validate-binary-version.js';

const maxAttempts = 5;
const maxRedirects = 5;
const downloadTimeoutMs = 30000;
const initialBackoffMs = 500;

/**
 * @param {URL} url
 * @param {AbortSignal} signal
 * @returns {Promise<import('http').IncomingMessage>}
 */
const getResponse = (url, signal) => new Promise((resolveResponse, reject) => {
	get(
		url,
		{ signal },
		resolveResponse,
	).on('error', reject);
});

/**
 * @param {string} tarballUrl
 * @param {string} binExecutableName
 * @param {string} directory
 */
const downloadAndExtract = async (
	tarballUrl,
	binExecutableName,
	directory,
) => {
	const controller = new AbortController();
	const timeout = setTimeout(() => {
		controller.abort(new Error('Binary download timed out.'));
	}, downloadTimeoutMs);
	try {
		let url = new URL(tarballUrl);
		for (let redirects = 0; ; redirects++) {
			const response = await getResponse(url, controller.signal);
			if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
				response.resume();
				if (!response.headers.location) throw new Error('Binary download redirect has no location.');
				if (redirects >= maxRedirects)
					throw new Error('Binary download exceeded its redirect limit.');
				url = new URL(response.headers.location, url);
				continue;
			}
			if (response.statusCode !== 200) {
				response.resume();
				throw new Error(`Failed to download binary: ${String(response.statusCode)}`);
			}
			await pipeline(
				response,
				x({
					cwd: directory,
					strip: 2,
					filter: (path, entry) => path === `package/bin/${binExecutableName}`
						&& 'type' in entry
						&& entry.type === 'File',
				}),
				{ signal: controller.signal },
			);
			return;
		}
	} finally {
		clearTimeout(timeout);
	}
};

/**
 * Downloads and validates in an isolated directory; failed attempts never replace a usable binary.
 * @param {{ binExecutableName: string, targetPackage: string, outputBinDir: string }} options
 */
export const loadMissingBinary = async ({
	binExecutableName,
	targetPackage,
	outputBinDir,
}) => {
	const fullName = `@package-pal/${targetPackage}`;
	/** @type {Record<string, string>} */
	const versions = packageJson.optionalDependencies;
	const version = versions[fullName];
	if (!version) throw new Error(`No version found for target package '${fullName}'.`);
	const tarballUrl = `https://registry.npmjs.org/${fullName}/-/${targetPackage}-${version}.tgz`;
	const parent = resolve(outputBinDir);
	mkdirSync(parent, { recursive: true });
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const stage = mkdtempSync(join(parent, '.download-'));
		try {
			try {
				await downloadAndExtract(
					tarballUrl,
					binExecutableName,
					stage,
				);
			} catch (error) {
				if (attempt === maxAttempts) throw error;
				const delay = initialBackoffMs * 2 ** (attempt - 1);
				console.warn(`Download failed (attempt ${String(attempt)}), retrying in ${String(delay)}ms...`);
				await new Promise(resolveDelay => setTimeout(resolveDelay, delay));
				continue;
			}
			const binary = join(stage, binExecutableName);
			if (!lstatSync(binary).isFile())
				throw new Error('Binary archive did not contain a regular executable.');
			chmodSync(binary, 0o755);
			validateBinaryVersion(version, binary);
			renameSync(binary, join(parent, binExecutableName));
			return version;
		} finally {
			removeStagingDirectory(stage, parent);
		}
	}
	throw new Error('Binary download exhausted its attempts.');
};
