import { dirname } from 'path';
import {
	assertDefined,
	runAsync,
} from '@package-pal/util';
import type { Logger } from '../../configuration/types/logger.ts';
import { getPackageExecutionGroups } from '../../graph/functions/get-package-execution-groups.ts';
import type { PackageGraphs } from '../../graph/types/package-graphs.ts';
import type { PackageOrder } from '../../graph/types/package-order.ts';
import { runSubprocess } from '../../process/functions/run-subprocess.ts';
import { ExitState } from '../../process/types/exit-state.ts';
import { SubprocessError } from '../../process/types/subprocess-error.ts';
import type { ForEachCommandCallback } from '../../types/for-each-command-callback.ts';

export const runForEachPackage = async (
	packageGraphs: PackageGraphs,
	packageOrder: PackageOrder,
	getCommand: ForEachCommandCallback,
	logger: Logger,
	topological = true,
	concurrency?: number,
) => {
	const controller = new AbortController();
	const isCancelled = () => controller.signal.aborted;
	const processPackageOrder = getPackageExecutionGroups(packageOrder, topological);

	for (const group of processPackageOrder) {
		await runAsync(
			group.map(packageName => async () => {
				try {
					if (isCancelled()) return;
					const packageNode = assertDefined(packageGraphs.dependencies.get(packageName));
					const processPackageProps = {
						name: packageName,
						dir: packageNode.packageData.dir,
					};
					const processPackageCwd = dirname(packageNode.packageData.path);

					const shellCommand = await getCommand(processPackageProps);
					if (!shellCommand || isCancelled()) {
						return;
					}

					const result = await runSubprocess({
						debugName: `run for ${packageName}`,
						shellCommand: shellCommand,
						cwd: processPackageCwd,
						env: {
							PP_PACKAGE_NAME: packageName,
							PP_PACKAGE_DIR: processPackageProps.dir,
						},
						signal: controller.signal,
						logger,
					});

					if (result.state === ExitState.Errored) {
						throw new SubprocessError('Command failed.', result.exitCode);
					}
				} catch (error) {
					controller.abort();
					throw error;
				}
			}),
			concurrency,
			controller.signal,
		);
	}
};
