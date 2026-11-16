import { identity } from '@package-pal/util';
import { Shell } from '../../types/shell.ts';
import type { TextProcessor } from '../types/text-processor.ts';
import { getShell } from './get-shell.ts';
import {
	parsePsShellFlags,
	PowerShellCommandType,
} from './parse-ps-shell-flags.ts';
import { createClixmlStripper } from './strip-clixml.ts';

export interface ShellCommands {
	commands: string[];
	stderrProcessor: TextProcessor;
}

export const getCommandsForShell = (shellCommand: string): ShellCommands => {
	const shell = getShell();

	switch (shell) {
		case Shell.cmd:
			return {
				commands: [
					shell,
					'/c',
					shellCommand,
				],
				stderrProcessor: {
					push: identity,
					end: () => '',
				},
			};

		case Shell.pwsh:
		case Shell.powershell:
			const {
				flags,
				command,
				type,
			} = parsePsShellFlags(shellCommand);

			if (type === PowerShellCommandType.Encoded) {
				return {
					commands: [
						shell,
						...flags,
						'-EncodedCommand',
						command,
					],
					stderrProcessor: createClixmlStripper(),
				};
			}

			const encodedCommand = Buffer.from(command || ' ', 'utf16le').toString('base64');
			return {
				commands: [
					shell,
					...flags,
					...(encodedCommand ? ['-EncodedCommand', encodedCommand] : []),
				],
				stderrProcessor: createClixmlStripper(),
			};

		default:
			return {
				commands: [
					shell,
					'-c',
					shellCommand,
				],
				stderrProcessor: {
					push: identity,
					end: () => '',
				},
			};
	}
};
