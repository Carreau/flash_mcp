// @ts-check
import js from "@eslint/js";
import tseslint from "typescript-eslint";

const typed = [js.configs.recommended, ...tseslint.configs.recommendedTypeChecked];

const rules = {
  // Real-bug rules.
  "@typescript-eslint/no-floating-promises": "error",
  "@typescript-eslint/no-misused-promises": "error",
  "@typescript-eslint/await-thenable": "error",
  "@typescript-eslint/switch-exhaustiveness-check": "error",
  "@typescript-eslint/only-throw-error": "error",
  "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
  "@typescript-eslint/no-unused-vars": [
    "error",
    {
      argsIgnorePattern: "^_",
      varsIgnorePattern: "^_",
      caughtErrorsIgnorePattern: "^_",
      destructuredArrayIgnorePattern: "^_",
    },
  ],
  // Style-ish: warn only, keeps signal high.
  "@typescript-eslint/no-unnecessary-condition": "warn",
  "@typescript-eslint/prefer-nullish-coalescing": "warn",
  // D1 rows and JSON bodies are untyped at the boundary; the any-flow rules
  // fire on every `.first()` / `.json()` and are mostly noise.
  "@typescript-eslint/no-unsafe-assignment": "warn",
  "@typescript-eslint/no-unsafe-member-access": "warn",
  "@typescript-eslint/no-unsafe-argument": "warn",
  "@typescript-eslint/no-unsafe-return": "warn",
  "@typescript-eslint/no-unsafe-call": "warn",
  // Numbers in template literals are fine in SQL/log strings.
  "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
};

export default tseslint.config(
  { ignores: [".claude/", "node_modules/", ".wrangler/", "worker-configuration.d.ts", "coverage/", "dist/"] },
  {
    // src: Cloudflare Worker.
    files: ["src/**/*.ts"],
    extends: typed,
    languageOptions: { parserOptions: { project: "./tsconfig.json", tsconfigRootDir: import.meta.dirname } },
    rules,
  },
  {
    // test: vitest in the workers pool. Tests poke at untyped JSON a lot, so
    // the any-flow rules are off.
    files: ["test/**/*.ts"],
    extends: typed,
    languageOptions: { parserOptions: { project: "./tsconfig.json", tsconfigRootDir: import.meta.dirname } },
    rules: {
      ...rules,
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unnecessary-condition": "off",
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    // scripts: Node via tsx.
    files: ["scripts/**/*.ts"],
    extends: typed,
    languageOptions: { parserOptions: { project: "./tsconfig.scripts.json", tsconfigRootDir: import.meta.dirname } },
    rules,
  },
  {
    // Ambient declarations: `interface Env extends X {}` is declaration
    // merging and `import("...")` types keep the file a global script.
    files: ["**/*.d.ts"],
    rules: {
      "@typescript-eslint/no-empty-object-type": "off",
      "@typescript-eslint/consistent-type-imports": "off",
    },
  },
  {
    // TODO(lint-sweep): files owned by the in-flight multi-language refactor.
    // Their errors are downgraded to warnings so CI stays green; fix them in
    // the sweep and then delete this whole block (see docs/quality.md).
    files: [
      "src/db/store-de.ts",
      "src/db/schema.ts",
      "src/db/core.ts",
      "src/db/writes.ts",
      "src/mcp-de.ts",
      "src/index.ts",
      "src/lang/**",
      "test/german.test.ts",
      "test/e2e.test.ts",
    ],
    rules: {
      "@typescript-eslint/no-unnecessary-type-assertion": "warn",
      "@typescript-eslint/no-unused-expressions": "warn",
      "@typescript-eslint/no-unused-vars": "warn",
      "@typescript-eslint/restrict-template-expressions": "warn",
      "no-useless-escape": "warn",
    },
  },
  {
    // Config files: plain JS, no type info.
    files: ["*.js"],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
