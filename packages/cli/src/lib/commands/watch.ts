import {
	type CommonFlags,
	buildCliCommand,
	commonParameters,
} from './common.ts';

export type Flags = CommonFlags;

export const watch = buildCliCommand<Flags>({
	loader: () => import('./functions/do-watch.ts'),
	parameters: commonParameters,
	docs: { brief: 'Watches package source file changes, and triggers respective hooks defined in config' },
});
