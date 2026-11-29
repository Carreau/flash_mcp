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
  and every migration after `0001_init.sql` must be additive. `DROP TABLE|DROP COLUMN|DELETE FROM|UPDATE`
  fails the test unless the statement carries `-- allow-destructive: <reason>`. The marker must be
  inside the statement, before its `;` (the migration reader drops comments between statements):

  ```sql
  DROP TABLE old_thing -- allow-destructive: replaced by new_thing in 0016
  ;
  ```

- **`test/perf.test.ts`**: counts D1 round trips per web API request (wraps the D1 prototypes)
  and fails when the review path grows: `/due` ≤ 3, `/rate` 3, `/grade-later` 2,
  `/api/languages` 2 (see "D1 round trips" in `docs/store-core.md`). It also covers the
  `review_id` retry contract.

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

## Lint sweep (done 2026-11-21)

The temporary `TODO(lint-sweep)` overrides (an ESLint block downgrading five rules, and knip `ignoreIssues`
for the multi-language files) are gone; every file is linted with the same rules. What the sweep changed:

- Untyped row fields (`Record<string, unknown>`) are read with `text()` (src/db/store-word.ts) instead of
  `String(x ?? "")`, which would print `[object Object]` for a non-string value (no-base-to-string).
- Comma-expression statements (`if (x) a.push(1), b.push(2)`) became blocks.
- Unused exports were un-exported; `NoteAdapter` is tagged `@public` (it's the documented interface for a
  new language). The per-language `SERVER_VERSION_*` exports are now covered by a test in test/mcp.test.ts.

## Formatting

Prettier 3.9 with `printWidth: 120` (`.prettierrc.json`); `npm run format` writes, `npm run format:check` runs in
`npm run check` and CI. Ignored (`.prettierignore`): generated files, migrations, vitest snapshots, and
`src/ui/app.html` (inline-whitespace-sensitive markup such as furigana `<ruby>`). The one-time reformat commit is
listed in `.git-blame-ignore-revs`; run `git config blame.ignoreRevsFile .git-blame-ignore-revs` once per clone.
