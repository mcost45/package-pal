import type { SchemaConfig } from '../schemas/config.ts';

/** Logging levels, from most verbose to silent. */
export type LogLevel = NonNullable<SchemaConfig['logLevel']>;

/** PackagePal configuration. Omitted options use the defaults applied when loading the config. */
export type Config = Readonly<SchemaConfig>;
