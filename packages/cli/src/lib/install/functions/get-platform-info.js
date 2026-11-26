import {
	arch,
	platform,
} from 'os';
import { binaryTargets } from '../binary-targets.js';

const usesMusl = () => {
	try {
		/** @type {{ header?: { glibcVersionRuntime?: unknown } }} */
		const report = process.report.getReport();
		return !report.header?.glibcVersionRuntime;
	} catch {
		return true;
	}
};

export const getPlatformInfo = () => {
	const os = platform();
	const cpu = arch();
	const musl = os === 'linux' && usesMusl();
	const candidates = binaryTargets.filter(target => target.os === os && target.musl === musl);
	const target = candidates.find(target => target.cpu === cpu) ?? candidates.find(target => target.cpu === 'x64');
	if (!target) throw new Error(`Unsupported target: ${os} ${cpu}.`);
	return {
		platform: os,
		arch: cpu,
		targetPackage: target.folder,
	};
};
