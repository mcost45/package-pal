import * as z from 'zod/mini';
import type * as core from 'zod/v4/core';

/** Preserves the original shape's property documentation through declaration emission and inference. */
export const zObject = <T extends core.$ZodShape>(
	shape: T,
	params?: string | core.$ZodObjectParams,
): z.ZodMiniObject<T> => {
	return z.object(shape, params);
};
