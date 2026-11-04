const shellFlagsWithParams = new Set([
	'-executionpolicy',
	'-windowstyle',
	'-version',
	'-inputformat',
	'-outputformat',
	'-workingdirectory',
	'-configurationname',
]);
const shellFlagsNoParams = new Set([
	'-noprofile',
	'-noninteractive',
	'-sta',
	'-mta',
	'-nologo',
	'-help',
	'-?',
	'-noexit',
	'-usewindowspowershell',
]);

export const PowerShellCommandType = {
	Text: 'Text',
	Encoded: 'Encoded',
} as const;

/** Parses shell options until the command boundary, preserving argument order and repeated values. */
export const parsePsShellFlags = (input: string) => {
	const flags: string[] = [];
	const tokens = /("[^"]*"|'[^']*'|\S+)/g;
	const unquote = (value: string) => (/^["']/.test(value) ? value.slice(1, -1) : value);
	for (let match = tokens.exec(input); match; match = tokens.exec(input)) {
		const token = match[0];
		const lower = token.toLowerCase();
		if (lower === '-command')
			return {
				type: PowerShellCommandType.Text,
				flags,
				command: input.slice(tokens.lastIndex).trimStart(),
			};
		if (lower === '-encodedcommand') {
			const value = tokens.exec(input);
			if (!value || input.slice(tokens.lastIndex).trim())
				throw new Error('-EncodedCommand requires one encoded command value.');
			return {
				type: PowerShellCommandType.Encoded,
				flags,
				command: unquote(value[0]),
			};
		}
		if (shellFlagsWithParams.has(lower)) {
			const value = tokens.exec(input);
			if (!value) throw new Error(`PowerShell option '${token}' requires a value.`);
			flags.push(token, unquote(value[0]));
		} else if (shellFlagsNoParams.has(lower)) flags.push(token);
		else
			return {
				type: PowerShellCommandType.Text,
				flags,
				command: input.slice(match.index),
			};
	}
	return {
		type: PowerShellCommandType.Text,
		flags,
		command: '',
	};
};
