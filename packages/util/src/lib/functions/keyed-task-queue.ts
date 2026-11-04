/** Serializes work for each key while allowing unrelated keys to run concurrently. */
export class KeyedTaskQueue<K> {
	private readonly tails = new Map<K, Promise<void>>();

	run<T>(key: K, action: () => Promise<T>): Promise<T> {
		const current = (this.tails.get(key) ?? Promise.resolve()).then(action);
		// A failed operation must not poison the queue for subsequent operations.
		const tail = current.then(() => undefined,
			() => undefined);
		this.tails.set(key, tail);
		void tail.then(() => {
			if (this.tails.get(key) === tail) this.tails.delete(key);
		});
		return current;
	}
}
