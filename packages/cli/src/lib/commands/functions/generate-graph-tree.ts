import { styleText } from 'util';
import type { PackageGraphs } from '@package-pal/core';

interface GenerateGraphTreeOptions {
	packageGraphs: PackageGraphs;
	comparePackages: (a: string, b: string) => number;
	dependents?: boolean | undefined;
	full?: boolean | undefined;
	packageName?: string | undefined;
	useColor?: boolean | undefined;
}

interface TreeFrame {
	name: string;
	prefix: string;
	isLast: boolean;
	seenInPath: Set<string>;
	isRoot: boolean;
}

export function generateGraphTree({
	packageGraphs,
	comparePackages,
	dependents = false,
	full = false,
	packageName,
	useColor = true,
}: GenerateGraphTreeOptions): string {
	const graph = dependents ? packageGraphs.dependents : packageGraphs.dependencies;

	const formatNode = (name: string, version: string | undefined): string => {
		const styledName = useColor ? styleText('cyan', name) : name;
		if (version) {
			const styledVersion = useColor ? styleText('dim', `@${version}`) : `@${version}`;
			return `${styledName}${styledVersion}`;
		}
		return styledName;
	};

	const formatCircular = (): string => {
		return useColor ? styleText('bold', styleText('red', ' (circular)')) : ' (circular)';
	};

	const lines: string[] = [];
	const globalVisited = new Set<string>();

	const printNode = ({
		name,
		prefix,
		isLast,
		seenInPath,
		isRoot,
	}: TreeFrame) => {
		const node = graph.get(name);
		const version = node?.packageData.version;

		const styledNode = formatNode(name, version);

		// Compute the current line
		let line = '';
		if (!isRoot) {
			line += prefix + (isLast ? '└── ' : '├── ');
		}
		line += styledNode;

		// Check for circular dependency in current path
		if (seenInPath.has(name)) {
			line += formatCircular();
			lines.push(line);
			return;
		}

		// Check if already visited globally
		const alreadyVisited = globalVisited.has(name);
		if (!full && alreadyVisited && !isRoot) {
			if (node?.pointsToPackages.size) {
				line += ' ...';
			}
			lines.push(line);
			return;
		}

		lines.push(line);

		// Record visit
		globalVisited.add(name);
		const childNames = Array.from(node?.pointsToPackages ?? []).sort(comparePackages);

		// Recurse into children
		if (!childNames.length) return;
		const nextSeenInPath = new Set(seenInPath);
		nextSeenInPath.add(name);

		const nextPrefix = isRoot ? '' : prefix + (isLast ? '    ' : '│   ');

		for (let i = 0; i < childNames.length; i++) {
			const childName = childNames[i];
			if (childName === undefined) {
				continue;
			}
			const isChildLast = i === childNames.length - 1;
			printNode({
				name: childName,
				prefix: nextPrefix,
				isLast: isChildLast,
				seenInPath: nextSeenInPath,
				isRoot: false,
			});
		}
	};

	if (packageName) {
		// Single package requested
		if (!graph.has(packageName)) {
			throw new Error(`Package "${packageName}" not found in the workspace.`);
		}
		printNode({
			name: packageName,
			prefix: '',
			isLast: true,
			seenInPath: new Set(),
			isRoot: true,
		});
		return lines.join('\n');
	}
	// Print entire graph
	// Determine root nodes:
	// - If dependents is false (dependencies direction), a root has 0 dependents (dependents in packageGraphs has 0 pointsToPackages).
	// - If dependents is true (dependents direction), a root has 0 dependencies (dependencies in packageGraphs has 0 pointsToPackages).
	const rootGraph = dependents ? packageGraphs.dependencies : packageGraphs.dependents;
	const roots: string[] = [];

	for (const [name, node] of rootGraph.entries()) {
		if (node.pointsToPackages.size === 0) {
			roots.push(name);
		}
	}

	const sortedRoots = roots.sort(comparePackages);

	// Print trees for all detected roots
	let first = true;
	for (const root of sortedRoots) {
		if (!first) {
			lines.push(''); // spacing between separate trees
		}
		first = false;
		printNode({
			name: root,
			prefix: '',
			isLast: true,
			seenInPath: new Set(),
			isRoot: true,
		});
	}

	// Print any leftover unvisited nodes (e.g. cycles disconnected from roots)
	const leftovers = Array.from(graph.keys())
		.filter(name => !globalVisited.has(name))
		.sort(comparePackages);

	for (const leftover of leftovers) {
		// A leftover might have already been visited by a previous leftover tree
		if (globalVisited.has(leftover)) {
			continue;
		}
		if (!first) {
			lines.push('');
		}
		first = false;
		printNode({
			name: leftover,
			prefix: '',
			isLast: true,
			seenInPath: new Set(),
			isRoot: true,
		});
	}

	return lines.join('\n');
}
