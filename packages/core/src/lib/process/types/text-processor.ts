export interface TextProcessor {
	push(chunk: string): string;
	end(): string;
}
