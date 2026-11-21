# Code quality

Run everything CI runs:

```
npm run check     # typecheck, lint, knip, test
```

Needs `wrangler.jsonc` (copy `wrangler.example.jsonc`) and `npm run cf-typegen` first.

## Tools

- **ESLint 10** flat config (`eslint.config.js`) with typescript-eslint type-aware
  `recommendedTypeChecked`. Separate blocks for `src` (Workers, `tsconfig.json`), `test`,
  and `scripts` (Node, `tsconfig.scripts.json`).
- **knip** (`knip.jsonc`): unused files, exports, types and dependencies.
- **`test/migrations.test.ts`**: migrations apply to a fresh D1 (also done by `test/setup.ts`),
  and every migration after 0006 must be additive. `DROP TABLE|DROP COLUMN|DELETE FROM|UPDATE`
  fails the test unless the statement carries `-- allow-destructive: <reason>`. The marker must be
  inside the statement, before its `;` (the migration reader drops comments between statements):

  ```sql
  DROP TABLE old_thing -- allow-destructive: replaced by new_thing in 0012
  ;
  ```
- **CI** (`.github/workflows/ci.yml`): read-only permissions, Node 22, npm cache. `npm audit
  --omit=dev --audit-level=high` runs as a non-blocking step.

## Rule choices

Errors (real-bug signal): `no-floating-promises`, `no-misused-promises`, `await-thenable`,
`switch-exhaustiveness-check`, `only-throw-error`, `consistent-type-imports`, `no-unused-vars`
(`_` prefix ignored), `no-unused-expressions`, `no-base-to-string`, plus the rest of
`recommendedTypeChecked`.

Warnings: `no-unnecessary-condition` and `prefer-nullish-coalescing` (many hits are intentional
`||` on empty strings / defensive checks under `noUncheckedIndexedAccess`), and the `no-unsafe-*`
family in `src`/`scripts` (D1 rows and JSON bodies are untyped at the boundary).

Off: `no-unsafe-*`, `no-explicit-any`, `no-unnecessary-condition` in `test/` (untyped JSON
responses); `no-empty-object-type` and `consistent-type-imports` in `*.d.ts` (declaration merging).

## TODO(lint-sweep)

These are temporary, owned by the multi-language refactor files, and exist only so CI is green:

1. `eslint.config.js`: the block marked `TODO(lint-sweep)` downgrades five rules to warnings for
   `src/db/{store-de,schema,core,writes}.ts`, `src/mcp-de.ts`, `src/index.ts`, `src/lang/**`,
   `test/german.test.ts`, `test/e2e.test.ts`. Fix the findings, then delete the block.
   Findings at setup time:
   - `no-unnecessary-type-assertion`: core.ts 2, store-de.ts 5, lang/de/parse.ts 1, mcp-de.ts 2, e2e.test.ts 3
   - `no-unused-expressions` (comma expressions like `a && x.push(1), y.push(2)`): core.ts 4, store-de.ts 4
   - `no-unused-vars`: index.ts:40
   - `no-useless-escape`: lang/de/answers.ts:80
   - `restrict-template-expressions`: e2e.test.ts:33
2. `knip.jsonc`: `ignoreIssues` hides unused exports/types in `core.ts`, `store-de.ts`, `schema.ts`,
   `mcp-de.ts`, `lang/**`. Remove the entries after the sweep (about 16 exports, e.g. `stableJson`,
   `sha256Hex`, `endedBy`, `pickState`, `deFace`, `matchWordDe`, `NoteAdapter`).

## Formatting

No formatter is enforced yet, to avoid whole-file diffs. Recommendation: add Prettier
(`printWidth: 120`, matching the current style) once the refactor lands, run it once in a
dedicated commit, then add `prettier --check` to `npm run check`.
