/** Shares an in-flight load; failed loads are evicted so subsequent calls can retry. */
export const getCachedPromise = <K, V>(
	cache: Map<K, Promise<V>>,
	key: K,
	load: () => Promise<V>,
): Promise<V> => {
	const cached = cache.get(key);
	if (cached) return cached;
	const pending = Promise.resolve().then(load);
	cache.set(key, pending);
	void pending.catch(() => {
		if (cache.get(key) === pending) cache.delete(key);
	});
	return pending;
};
