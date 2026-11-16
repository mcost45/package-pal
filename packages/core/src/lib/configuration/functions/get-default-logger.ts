import {
	assertDefined,
	noOp,
} from '@package-pal/util';
import type { LogLevel } from '../types/config.ts';
import type { Logger } from '../types/logger.ts';

const levelOrder: Record<LogLevel, number> = {
	debug: 0,
	info: 1,
	warn: 2,
	error: 3,
	silent: Infinity,
};

export const getDefaultLogger = (logLevel: LogLevel): Logger => {
	const level = assertDefined(levelOrder[logLevel]);

	return {
		debug: level <= levelOrder.debug ? (...data) => { console.debug(...data); } : noOp,
		info: level <= levelOrder.info ? (...data) => { console.info(...data); } : noOp,
		warn: level <= levelOrder.warn ? (...data) => { console.warn(...data); } : noOp,
		error: level <= levelOrder.error ? (...data) => { console.error(...data); } : noOp,
	};
};
