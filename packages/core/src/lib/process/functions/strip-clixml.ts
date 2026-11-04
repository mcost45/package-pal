import type { ValueOf } from '@package-pal/util';
import type { TextProcessor } from '../types/text-processor.ts';

const ClixmlPhase = {
	Plain: 'Plain',
	Xml: 'Xml',
	Ended: 'Ended',
} as const;
const markers = [
	'#< CLIXML',
	'<Objs',
	'<Obj',
	'<S S="Error"',
];

const decodeText = (value: string) => value
	.replace(/&(?:lt|gt|amp|quot|apos|#\d+|#x[\da-f]+);/gi, (entity) => {
		switch (entity.toLowerCase()) {
			case '&lt;':
				return '<';
			case '&gt;':
				return '>';
			case '&amp;':
				return '&';
			case '&quot;':
				return '"';
			case '&apos;':
				return '\'';
			default: {
				const hex = entity[2]?.toLowerCase() === 'x';
				const code = parseInt(entity.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
				return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
			}
		}
	})
// Decode once: an escaped underscore can itself introduce an apparent escape sequence.
	.replace(/_x([\da-f]{4})_/gi, (_match: string, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/** Incremental CLIXML framing and scalar decoding, independent of stream chunk boundaries. */
export const createClixmlStripper = (): TextProcessor => {
	let phase: ValueOf<typeof ClixmlPhase> = ClixmlPhase.Plain;
	let buffer = '';
	const stack: {
		name: string;
		suppressed: boolean;
		output: boolean;
		text: string;
	}[] = [];
	const consume = (ending: boolean) => {
		let output = '';
		while (buffer) {
			if (phase === ClixmlPhase.Plain) {
				const positions = markers
					.map(marker => ({
						marker,
						index: buffer.indexOf(marker),
					}))
					.filter(entry => entry.index >= 0);
				const next = positions.sort((a, b) => a.index - b.index)[0];
				if (next) {
					output += buffer.slice(0, next.index);
					buffer = buffer.slice(next.index + (next.marker === '#< CLIXML' ? next.marker.length : 0));
					phase = ClixmlPhase.Xml;
					continue;
				}
				let retained = 0;
				if (!ending)
					for (const marker of markers) {
						for (
							let length = Math.min(marker.length - 1, buffer.length);
							length > retained;
							length--
						) {
							if (marker.startsWith(buffer.slice(-length))) {
								retained = length;
								break;
							}
						}
					}
				output += buffer.slice(0, buffer.length - retained);
				buffer = retained ? buffer.slice(-retained) : '';
				break;
			}
			if (!buffer.startsWith('<')) {
				const end = buffer.indexOf('<');
				const text = end < 0 ? buffer : buffer.slice(0, end);
				const frame = stack.at(-1);
				if (frame?.output) frame.text += text;
				buffer = end < 0 ? '' : buffer.slice(end);
				continue;
			}
			if (buffer.startsWith('<!--')) {
				const end = buffer.indexOf('-->');
				if (end < 0) break;
				buffer = buffer.slice(end + 3);
				continue;
			}
			const token = /^<(?:[^"'<>]|"[^"]*"|'[^']*')*>/.exec(buffer)?.[0];
			if (!token) break;
			buffer = buffer.slice(token.length);
			if (token.startsWith('<?') || token.startsWith('<!')) continue;
			const name = /^<\/?([^\s/>]+)/.exec(token)?.[1];
			if (!name) continue;
			if (!stack.length && ![
				'Objs',
				'Obj',
				'S',
			].includes(name)) {
				output += token;
				phase = ClixmlPhase.Plain;
				continue;
			}
			if (token.startsWith('</')) {
				const frame = stack.pop();
				if (frame?.output) output += decodeText(frame.text);
				if (name === 'Objs' || !stack.length) phase = ClixmlPhase.Plain;
				continue;
			}
			const stream = /\bS\s*=\s*["']([^"']*)["']/.exec(token)?.[1];
			const suppressed = stack.at(-1)?.suppressed === true || stream === 'progress';
			if (!token.endsWith('/>'))
				stack.push({
					name,
					suppressed,
					output: name === 'S' && !suppressed,
					text: '',
				});
			else if (!stack.length) phase = ClixmlPhase.Plain;
		}
		if (ending) {
			for (const frame of stack) if (frame.output) output += decodeText(frame.text);
			// Preserve truncated diagnostics instead of silently losing the final fragment.
			output += buffer;
			buffer = '';
			stack.length = 0;
		}
		return output;
	};
	return {
		push(chunk) {
			if (phase === ClixmlPhase.Ended) throw new Error('Cannot process text after end.');
			buffer += chunk;
			return consume(false);
		},
		end() {
			if (phase === ClixmlPhase.Ended) return '';
			const output = consume(true);
			phase = ClixmlPhase.Ended;
			return output;
		},
	};
};
