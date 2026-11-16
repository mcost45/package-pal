import * as z from 'zod/mini';
import type { SubprocessCallback } from '../types/subprocess-callback.ts';

// Validate that the hook is callable without wrapping or invoking the user's function.
export const zSubprocessCallback = <T = void>(): z.ZodMiniType<SubprocessCallback<T>> => {
	return z.custom<SubprocessCallback<T>>(value => typeof value === 'function', { message: 'Expected a function' });
};
