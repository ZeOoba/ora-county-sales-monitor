// Flat ESLint config. Scope is src/ and test/ only (the scaffold dirs .examples/.agents/.claude are
// vendor templates, not ORA code). Type-aware rules are deliberately NOT enabled: the gate is
// `tsc --noEmit` for types; this layer catches dead code and unsafe patterns cheaply.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", ".examples/**", ".agents/**", ".claude/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts", "test/**/*.ts"],
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
);
