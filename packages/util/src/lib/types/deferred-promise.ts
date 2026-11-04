export interface DeferredPromise<T> {
	resolve: (value: PromiseLike<T> | T) => void;
	reject: (reason?: unknown) => void;
	promise: Promise<T>;
}
