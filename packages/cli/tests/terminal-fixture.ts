// Substitute only terminal capabilities; input, output, Clack, and CLI code stay real.
// Bun's native PTY support is POSIX-only, so use pipes for portable keyboard tests.
Object.defineProperty(
	process.stdin,
	'isTTY',
	{ value: true },
);
process.stdin.setRawMode = () => process.stdin;
Object.defineProperty(
	process.stdout,
	'isTTY',
	{ value: true },
);
process.stdout.columns = 100;
process.stdout.rows = 40;
