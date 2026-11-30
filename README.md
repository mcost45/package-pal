# package-pal

PackagePal manages dependency graphs, version bumps, and commands across
package.json and MSBuild workspaces.

Install dependencies and run the CLI from source.

```bash
bun install
bun run packages/cli/src/index.ts --help
bun run packages/cli/src/index.ts list
```

Preview a version bump or build. Add `--json` for structured output.

```sh
bun run packages/cli/src/index.ts bump @package-pal/util major --dry-run
bun run packages/cli/src/index.ts for-each --dry-run "bun run build"
```

Run the full test suite with `bun run test`.
