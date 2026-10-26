export class SubprocessError extends Error {
	readonly exitCode: number | undefined;

	constructor(message: string, exitCode: number | undefined) {
		super(message);
		this.exitCode = exitCode;
	}
}
