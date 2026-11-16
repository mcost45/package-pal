/**
 * Synchronous or asynchronous JavaScript callback with an optional shell command result.
 * Promise results are awaited. A non-empty string runs as a shell command after the callback completes.
 * Return nothing (`void`/`undefined`), directly or via a promise, to run JavaScript only.
 */
// eslint-disable-next-line @typescript-eslint/no-invalid-void-type
export type SubprocessCallback<T> = (props: T) => string | Promise<string | undefined | void> | void;
