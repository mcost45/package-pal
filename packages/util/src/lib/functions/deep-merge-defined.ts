import type { DeepFilterDefined } from '../types/deep-filter-defined.ts';
import { assertDefined } from './assert-defined.ts';
import { isDefined } from './is-defined.ts';

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
	return (
		typeof value === 'object'
		&& value !== null
		&& !Array.isArray(value)
		&& Object.prototype.toString.call(value) === '[object Object]'
	);
};

export const deepMergeDefined = <A extends object, B extends object>(
	a: A,
	b: B,
): A & DeepFilterDefined<B> => {
	const result = { ...a } as Record<string, unknown>;
	const stack: {
		target: Record<string, unknown>;
		source: Record<string, unknown>;
	}[] = [{
		target: result,
		source: b as Record<string, unknown>,
	}];

	while (stack.length) {
		const {
			target,
			source,
		} = assertDefined(stack.pop());

		for (const key in source) {
			if (!Object.prototype.hasOwnProperty.call(source, key)) {
				continue;
			}

			const sourceVal = source[key];
			const targetVal = target[key];

			if (!isDefined(sourceVal)) {
				continue;
			}

			if (isPlainObject(targetVal) && isPlainObject(sourceVal)) {
				const child = { ...targetVal };
				Object.defineProperty(
					target,
					key,
					{
						value: child,
						writable: true,
						enumerable: true,
						configurable: true,
					},
				);
				stack.push({
					target: child,
					source: sourceVal,
				});
			} else {
				Object.defineProperty(
					target,
					key,
					{
						value: sourceVal,
						writable: true,
						enumerable: true,
						configurable: true,
					},
				);
			}
		}
	}

	return result as A & DeepFilterDefined<B>;
};
