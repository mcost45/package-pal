export const canUseTerminal = ({ json }: { json?: boolean }) => {
	const ci = process.env.CI?.toLowerCase();
	return !json
		&& process.stdin.isTTY
		&& process.stdout.isTTY
		&& (!ci || ci === 'false' || ci === '0');
};
