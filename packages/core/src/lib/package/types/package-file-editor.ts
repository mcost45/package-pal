import { Buffer } from 'buffer';
import { resolve } from 'path';
import {
	normalisePath,
	getCachedPromise,
} from '@package-pal/util';
import type { ValueOf } from '@package-pal/util';

export const PackageFileMode = {
	Live: 'Live',
	Preview: 'Preview',
} as const;
export type PackageFileMode = ValueOf<typeof PackageFileMode>;

export interface PackageFileChange {
	path: string;
	previousContent: string;
	content: string;
}

/** File access for adapter edits. Preview reads see earlier staged writes. */
export class PackageFileEditor {
	private readonly files: Map<string, Promise<PackageFileChange>> | undefined;
	private readonly inputs = new Map<string, Uint8Array>();
	readonly mode: PackageFileMode;

	constructor(mode: PackageFileMode | boolean = PackageFileMode.Live) {
		this.mode
			= typeof mode === 'boolean' ? (mode ? PackageFileMode.Preview : PackageFileMode.Live) : mode;
		if (this.mode === PackageFileMode.Preview) this.files = new Map();
	}

	read(path: string, decode?: (bytes: Uint8Array) => string): Promise<string> {
		if (!this.files) return decode
			? Bun.file(path).bytes()
					.then(decode)
			: Bun.file(path).text();
		const key = normalisePath(resolve(path));
		const file = getCachedPromise(
			this.files,
			key,
			async () => {
				const bytes = await Bun.file(path).bytes();
				const value = decode ? decode(bytes) : await new Blob([bytes]).text();
				this.inputs.set(key, bytes);
				return {
					path: key,
					previousContent: value,
					content: value,
				};
			},
		);
		return file.then(value => value.content);
	}

	/** Keep native byte parsing on normal runs; staged previews expose text. */
	readForParsing(path: string, decode: (bytes: Uint8Array) => string): Promise<string | Uint8Array> {
		return this.files ? this.read(path, decode) : Bun.file(path).bytes();
	}

	write(path: string, content: string): Promise<number | undefined> {
		return this.files ? this.stage(path, content) : Bun.write(path, content);
	}

	private async stage(path: string, content: string): Promise<undefined> {
		await this.read(path);
		const file = await this.files?.get(normalisePath(resolve(path)));
		if (file) file.content = content;
	}

	async changes(): Promise<PackageFileChange[]> {
		if (!this.files) return [];
		return (await Promise.all(this.files.values()))
			.filter(file => file.content !== file.previousContent)
			.map(file => ({ ...file }))
			.sort((a, b) => a.path.localeCompare(b.path));
	}

	/** Check every preview read, including files that did not need an edit. */
	async validate(): Promise<void> {
		await Promise.all([...this.inputs].map(async ([path, original]) => {
			const message = `File '${path}' changed since the bump preview. No changes were applied.`;
			const current = await Bun.file(path).bytes()
				.catch((cause: unknown) => {
					throw new Error(message, { cause });
				});
			if (current.length !== original.length || Buffer.compare(current, original) !== 0) {
				throw new Error(message);
			}
		}));
	}
}
