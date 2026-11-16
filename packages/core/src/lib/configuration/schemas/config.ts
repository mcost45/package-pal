import 'zod/compile';
import * as z from 'zod/mini';
import { zLooseObjectWithoutIndexSignature } from '../functions/z-loose-object-without-index-signature.ts';
import { zObject } from '../functions/z-object.ts';
import { zSubprocessCallback } from '../functions/z-subprocess-callback.ts';
import type { BumpPackageCallbackProps } from '../types/bump-package-callback-props.ts';
import type { BumpPackagesReadyCallbackProps } from '../types/bump-packages-ready-callback-props.ts';
import type { Logger } from '../types/logger.ts';
import type { PackagesReadyCallbackProps } from '../types/packages-ready-callback-props.ts';
import type { ProcessPackageCallbackProps } from '../types/process-package-callback-props.ts';

export const LogLevel = z.enum([
	'debug',
	'info',
	'warn',
	'error',
	'silent',
]);

export const Config = zObject({
	/**
	 * Logger to use for PackagePal messages. Methods are called with the logger as their receiver.
	 * Defaults to the console logger configured by `logLevel`.
	 */
	logger: z.optional(z.custom<Logger>((value: unknown) => {
		return typeof value === 'object' && value !== null
			&& ([
				'debug',
				'info',
				'warn',
				'error',
			] as const).every(method => typeof (value as Logger)[method] === 'function');
	}, { message: 'Expected a logger with debug, info, warn, and error methods' })),
	/**
	 * The package adapter to use for scanning and parsing monorepo packages.
	 * @default 'auto'
	 */
	adapter: z.optional(z.enum([
		'package-json',
		'msbuild',
		'auto',
	])),
	/**
	 * Tell PackagePal where to look for package files.
	 * @default 'packages/*'
	 * @example
	 * // ppal.config.json
	 * { "packages": "packages/*" }
	 */
	packages: z.optional(z.union([z.string(), z.array(z.string())])),
	/** Versioning strategy. */
	version: z.optional(zObject({
		/**
		 * Pre-release identifier to use when bumping versions.
		 * @default ''
		 * @example
		 * // ppal.config.json
		 * { "version": { "preId": "beta" } }
		 */
		preId: z.optional(z.string()),
		/**
		 * If true, all dependencies will be bumped to the new version exactly (no ranges or wildcards).
		 * @default false
		 */
		exact: z.optional(z.boolean()),
	})),
	/** Configuration for bumping packages and triggering tasks after version updates. */
	bump: z.optional(zLooseObjectWithoutIndexSignature({
		/** Patterns to ignore and prevent bumping matching package manifests or package directories. */
		ignore: z.optional(z.union([z.string(), z.array(z.string())])),
		/**
		 * Lifecycle hooks for bumped packages.
		 * Hooks may run synchronous or asynchronous JavaScript. Promise results are awaited.
		 * Return or resolve to a non-empty string to run it as a shell command after the hook completes;
		 * return or resolve without a value (`void`/`undefined`) to run JavaScript only.
		 */
		hooks: z.optional(zObject({
			/** Called before each bumped package's processing hook. */
			onBeforeProcessPackage: z.optional(zSubprocessCallback<BumpPackageCallbackProps>()),
			/** Called to process each bumped package after its version has been updated. */
			onProcessPackage: z.optional(zSubprocessCallback<BumpPackageCallbackProps>()),
			/** Called after each bumped package's processing hook and any returned shell command complete. */
			onAfterProcessPackage: z.optional(zSubprocessCallback<BumpPackageCallbackProps>()),
			/** Called after all bumped packages have been processed, before packages ready. */
			onBeforePackagesReady: z.optional(zSubprocessCallback<BumpPackagesReadyCallbackProps>()),
			/** Called after all bumped packages have been processed. */
			onPackagesReady: z.optional(zSubprocessCallback<BumpPackagesReadyCallbackProps>()),
			/** Called after all bumped packages have been processed, after packages ready. */
			onAfterPackagesReady: z.optional(zSubprocessCallback<BumpPackagesReadyCallbackProps>()),
		})),
		/** Subprocess behavior options when running bump hook commands. */
		subprocess: z.optional(zObject({
			/**
			 * Limits parallel bump package hook commands to a positive integer.
			 * A null or omitted value leaves concurrency unlimited.
			 * @default null
			 */
			concurrency: z.nullish(z.int().check(z.positive())),
		})),
	})),
	/** Configuration for watching packages and triggering tasks on change. */
	watch: z.optional(zLooseObjectWithoutIndexSignature({
		/**
		 * Delay (in milliseconds) before triggering after detecting a change.
		 * @default 500
		 */
		debounceMs: z.optional(z.number()),
		/** Patterns to ignore and prevent watch updates from matching files. */
		ignore: z.optional(z.union([z.string(), z.array(z.string())])),
		/**
		 * Lifecycle hooks to tap into different stages of topological package processing and readiness.
		 * Hooks may run synchronous or asynchronous JavaScript. Promise results are awaited.
		 * Return or resolve to a non-empty string to run it as a shell command after the hook completes;
		 * return or resolve without a value (`void`/`undefined`) to run JavaScript only.
		 */
		hooks: z.optional(zObject({
			/** Called once when watch is initialised. */
			onInit: z.optional(zSubprocessCallback()),
			/** Called before each package is processed. */
			onBeforeProcessPackage: z.optional(zSubprocessCallback<ProcessPackageCallbackProps>()),
			/** Called to process each package. */
			onProcessPackage: z.optional(zSubprocessCallback<ProcessPackageCallbackProps>()),
			/** Called if an error occurs while processing a package. */
			onProcessPackageError: z.optional(zSubprocessCallback<ProcessPackageCallbackProps>()),
			/** Called after each package is successfully processed. */
			onAfterProcessPackage: z.optional(zSubprocessCallback<ProcessPackageCallbackProps>()),
			/** Called after all packages have been processed, before packages ready. */
			onBeforePackagesReady: z.optional(zSubprocessCallback<PackagesReadyCallbackProps>()),
			/** Called after all packages have been processed. */
			onPackagesReady: z.optional(zSubprocessCallback<PackagesReadyCallbackProps>()),
			/** Called after all packages have been processed, after packages ready. */
			onAfterPackagesReady: z.optional(zSubprocessCallback<PackagesReadyCallbackProps>()),
		})),
		/** Subprocess behavior options when running package commands. */
		subprocess: z.optional(zObject({
			/**
			 * If true, keep previous processes alive on changes when possible.
			 * @default false
			 */
			partialProcessing: z.optional(z.boolean()),
			/**
			 * Limits parallel processing of non-dependent packages to a positive integer.
			 * A null or omitted value leaves concurrency unlimited.
			 * @default null
			 */
			concurrency: z.nullish(z.int().check(z.positive())),
			/**
			 * A string or list of strings that indicates a long-running subprocess is "ready" - from stdout or stderr.
			 * @example
			 * { "watch": { "subprocess": { "matchLongRunningOutputAsReady": ["Listening on port"] } } }
			 */
			matchLongRunningOutputAsReady: z.nullish(z.union([z.string(), z.array(z.string())])),
			/**
			 * A string or list of strings that indicates a long-running subprocess has errored - from stdout or stderr.
			 * @example
			 * { "watch": { "subprocess": { "matchLongRunningOutputAsErrored": ["ERROR"] } } }
			 */
			matchLongRunningOutputAsErrored: z.nullish(z.union([z.string(), z.array(z.string())])),
		})),
	})),
	/**
	 * Controls the verbosity of logs.
	 * @default 'info'
	 * @example
	 * { "logLevel": "debug" }
	 */
	logLevel: z.optional(LogLevel),
});

export type SchemaConfig = z.infer<typeof Config>;
