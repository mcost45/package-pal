import { PassThrough } from 'stream';
import type { TransformCallback } from 'stream';
import type { ValueOf } from '@package-pal/util';

const InputState = {
	Created: 'Created',
	Forwarding: 'Forwarding',
	Interruptible: 'Interruptible',
	Closed: 'Closed',
} as const;

/** Keep the native terminal reader alive across individual prompt lifetimes. */
class TerminalInput extends PassThrough {
	private state: ValueOf<typeof InputState> = InputState.Created;
	private originalRaw = false;
	private originalFlowing: boolean | null = null;

	open() {
		if (this.state === InputState.Closed) throw new Error('Terminal input is closed.');
		if (this.state !== InputState.Created) return this;
		this.originalRaw = process.stdin.isRaw;
		this.originalFlowing = process.stdin.readableFlowing;
		this.state = this.originalRaw ? InputState.Forwarding : InputState.Interruptible;
		// Start the native Windows reader in raw mode, before piping can resume it.
		process.stdin.setRawMode(true);
		process.stdin.pipe(this);
		return this;
	}

	get isTTY() {
		return process.stdin.isTTY;
	}

	get isRaw() {
		return this.state === InputState.Forwarding;
	}

	setRawMode(raw: boolean) {
		if (this.state === InputState.Created || this.state === InputState.Closed) {
			throw new Error('Terminal input is not open.');
		}
		// Clack changes the logical input mode for each question. The native
		// reader stays raw until close(), avoiding Windows read cancellation.
		this.state = raw ? InputState.Forwarding : InputState.Interruptible;
		return this;
	}

	override _transform(
		chunk: Buffer,
		encoding: BufferEncoding,
		callback: TransformCallback,
	) {
		if (this.state === InputState.Closed || this.state === InputState.Created) {
			callback();
			return;
		}
		if (this.state === InputState.Interruptible && chunk.includes(3)) {
			if (process.listenerCount('SIGINT')) process.emit('SIGINT');
			else {
				closeTerminalInput();
				process.exit(130);
			}
			callback();
			return;
		}
		super._transform(
			chunk,
			encoding,
			callback,
		);
	}

	close() {
		if (this.state === InputState.Closed) return;
		if (this.state === InputState.Created) {
			this.state = InputState.Closed;
			this.destroy();
			return;
		}
		this.state = InputState.Closed;
		process.stdin.unpipe(this);
		if (this.originalFlowing !== true) process.stdin.pause();
		process.stdin.setRawMode(this.originalRaw);
		this.destroy();
	}
}

const input = new TerminalInput();

export const getTerminalInput = () => input.open();

export const closeTerminalInput = () => {
	input.close();
};
