import type { ValueOf } from '@package-pal/util';
import type { Logger } from '../../configuration/types/logger.ts';
import type { PackageGraph } from '../../graph/types/package-graph.ts';

export const WatchSessionPhase = {
	Active: 'Active',
	Failed: 'Failed',
	Cancelled: 'Cancelled',
} as const;

/** One generation of related processes. Retired generations never mutate their successors. */
export class WatchSession {
	readonly controller = new AbortController();
	readonly tasks = new Set<Promise<unknown>>();
	private readonly recoveries = new Set<Promise<void>>();
	coverage: PackageGraph | undefined;
	phase: ValueOf<typeof WatchSessionPhase> = WatchSessionPhase.Active;

	private readonly logger: Logger;

	constructor(logger: Logger) {
		this.logger = logger;
	}

	track<T>(task: Promise<T>): Promise<T> {
		this.tasks.add(task);
		const remove = () => {
			this.tasks.delete(task);
		};
		void task.then(remove, remove);
		return task;
	}

	trackRecovery(task: Promise<void>) {
		this.recoveries.add(task);
		const remove = () => {
			this.recoveries.delete(task);
		};
		void task.then(remove, remove);
		return this.track(task);
	}

	async waitForRecovery() {
		while (this.recoveries.size) await Promise.allSettled(this.recoveries);
	}

	fail(error?: unknown) {
		if (this.phase !== WatchSessionPhase.Active) return;
		this.phase = WatchSessionPhase.Failed;
		this.coverage = undefined;
		try {
			if (error !== undefined) this.logger.error(error);
			this.logger.error('Processing failed.');
		} finally {
			this.controller.abort(error);
		}
	}

	cancel() {
		if (this.phase === WatchSessionPhase.Active) this.phase = WatchSessionPhase.Cancelled;
		this.controller.abort();
	}

	async drain() {
		while (this.tasks.size) await Promise.allSettled(this.tasks);
	}
}
