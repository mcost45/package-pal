import {
	expect,
	test,
} from 'bun:test';
import { getLineBufferedWriter } from '../src/lib/process/functions/get-line-buffered-writer.ts';
import {
	parsePsShellFlags,
	PowerShellCommandType,
} from '../src/lib/process/functions/parse-ps-shell-flags.ts';
import { createClixmlStripper } from '../src/lib/process/functions/strip-clixml.ts';

test.each([
	['#< CLIXML\n<Objs><S S="Error">oops_x000D__x000A_</S></Objs>', 'oops\r\n'],
	['before\n#< CLIXML\n<Objs><Obj S="progress"><S>noise</S></Obj><S S="Error">a &lt; b &amp; c_x005F_x0041_</S></Objs>after\n', 'before\na < b & c_x0041_after\n'],
	['plain a < b and an incomplete #< C', 'plain a < b and an incomplete #< C'],
	['plain <Object>text</Object> tail', 'plain <Object>text</Object> tail'],
	['#< CLIXML\n<Objs/>after', 'after'],
])('Preserves diagnostic text at every chunk boundary: %s', (input, expected) => {
	const process = (chunks: string[]) => {
		const stripper = createClixmlStripper();
		return chunks.map(chunk => stripper.push(chunk)).join('') + stripper.end();
	};
	expect(process([input])).toBe(expected);
	for (let split = 0; split <= input.length; split++)
		expect(process([input.slice(0, split), input.slice(split)])).toBe(expected);
	expect(process(Array.from({ length: input.length }, (_, index) => input.slice(index, index + 1)))).toBe(expected);
});

test('Line writers distinguish reusable flush from terminal end', () => {
	const lines: string[] = [];
	const writer = getLineBufferedWriter(
		'>',
		undefined,
		(line) => {
			lines.push(line);
		},
	);
	writer.write('a\r');
	writer.write('\nb');
	writer.flush();
	writer.write('c');
	writer.end();
	writer.end();
	expect(lines).toEqual([
		'>a\n',
		'>b\n',
		'>c\n',
	]);
	expect(() => {
		writer.write('late');
	}).toThrow('ended');
});

test('PowerShell options preserve repeated values and stop at explicit command boundaries', () => {
	const result = parsePsShellFlags('-Version 5 -ExecutionPolicy 5 -Command Write-Output "Hello"');
	expect(result.flags).toEqual([
		'-Version',
		'5',
		'-ExecutionPolicy',
		'5',
	]);
	expect(result.command).toBe('Write-Output "Hello"');
	expect(result.type).toBe(PowerShellCommandType.Text);
	expect(parsePsShellFlags('-NoProfile -EncodedCommand "abcd"')).toEqual({
		type: PowerShellCommandType.Encoded,
		flags: ['-NoProfile'],
		command: 'abcd',
	});
	expect(() => parsePsShellFlags('-ExecutionPolicy')).toThrow('requires a value');
	expect(() => parsePsShellFlags('-EncodedCommand')).toThrow('requires one');
});
