import type { ExitState } from './exit-state.ts';

export type SubprocessResult
	= | {
		state: typeof ExitState.Completed;
		exitCode: 0;
	}
	| {
		state: typeof ExitState.Errored;
		exitCode: number;
	}
	| {
		state: typeof ExitState.Cancelled;
		exitCode?: number;
	};
