import { resolve } from 'path';
import { normalisePath } from '@package-pal/util';

export interface PackageFileChange {
	path: string;
	previousContent: string;
	content: string;
}

/** File access for adapter edits. Preview reads see earlier staged writes. */
export class PackageFileEditor {
	private readonly files: Map<string, Promise<PackageFileChange>> | undefined;

	constructor(dryRun = false) {
		if (dryRun) this.files = new Map();
	}

	read(path: string, decode?: (bytes: Uint8Array) => string): Promise<string> {
		if (!this.files) return decode
			? Bun.file(path).bytes()
					.then(decode)
			: Bun.file(path).text();
		const key = normalisePath(resolve(path));
		let file = this.files.get(key);
		if (!file) {
			const content = decode
				? Bun.file(path).bytes()
						.then(decode)
				: Bun.file(path).text();
			file = content.then(value => ({
				path: key,
				previousContent: value,
				content: value,
			}));
			this.files.set(key, file);
		}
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
			.sort((a, b) => a.path.localeCompare(b.path));
	}
}
