# package-pal

PackagePal manages dependency graphs, version bumps, and commands across
package.json and MSBuild workspaces.

Install dependencies:

```bash
bun install
```

Run the CLI from source. Use `--help` for commands and options:

```bash
bun run packages/cli/src/index.ts list
bun run packages/cli/src/index.ts --help
```

Use `--dry-run` with `bump` or `for-each` to preview the work. Add `--json` for
structured output:

```sh
ppal bump lib major --dry-run
ppal for-each --dry-run "bun run build"
```
