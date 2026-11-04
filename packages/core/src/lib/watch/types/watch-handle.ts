import type { ValueOf } from '@package-pal/util';

export const WatchPhase = {
	Initializing: 'Initializing',
	Watching: 'Watching',
	Closing: 'Closing',
	Closed: 'Closed',
	Failed: 'Failed',
} as const;

export type WatchPhase = ValueOf<typeof WatchPhase>;

export interface WatchHandle {
	readonly phase: WatchPhase;
	/** Resolves after initialization and the initial readiness hooks. */
	readonly ready: Promise<void>;
	/** Settles after all owned work has drained; rejects on a fatal watcher error. */
	readonly closed: Promise<void>;
	/** Cancels immediately and waits for owned work to settle. Safe to call repeatedly. */
	close(): Promise<void>;
}
