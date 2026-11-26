/** Hooks are awaited. Return a non-empty string to run a shell command, or return nothing to run JavaScript only. */
// eslint-disable-next-line @typescript-eslint/no-invalid-void-type
export type SubprocessCallback<T> = (props: T) => string | Promise<string | undefined | void> | void;
