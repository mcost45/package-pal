import { identity } from '@package-pal/util';

const WriterPhase = {
	Open: 'Open',
	Ended: 'Ended',
} as const;

/**
 * Creates a writer that buffers input chunks and writes them line-by-line, prepending a prefix to each line.
 */
export const getLineBufferedWriter = (
	prefix: string,
	style: (s: string) => string = identity,
	write: (chunk: string) => void = process.stdout.write.bind(process.stdout),
) => {
	let buffer = '';
	const state: { phase: typeof WriterPhase.Open | typeof WriterPhase.Ended } = { phase: WriterPhase.Open };
	const flush = () => {
		if (!buffer) return;
		write(`${prefix}${style(buffer)}\n`);
		buffer = '';
	};

	return {
		write: (chunk: string | null) => {
			if (state.phase === WriterPhase.Ended)
				throw new Error('Cannot write after the line writer has ended.');
			if (chunk === null) {
				flush();
				return;
			}

			buffer += chunk;
			let start = 0;
			let newlineIndex = buffer.indexOf('\n');

			while (newlineIndex !== -1) {
				let end = newlineIndex;

				// Handle CRLF (\r\n)
				if (end > start && buffer[end - 1] === '\r') {
					end--;
				}

				const line = buffer.slice(start, end);
				write(`${prefix}${style(line)}\n`);

				start = newlineIndex + 1;
				newlineIndex = buffer.indexOf('\n', start);
			}

			// Keep only the remaining partial line in the buffer
			buffer = buffer.slice(start);
		},
		flush,
		end() {
			if (state.phase === WriterPhase.Ended) return;
			flush();
			state.phase = WriterPhase.Ended;
		},
	};
};
