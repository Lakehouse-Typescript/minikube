import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

const config = defineConfig(
  { ignores: ["dist/**", "coverage/**", "node_modules/**"] },
  { files: ["**/*.{js,mjs}"], extends: [js.configs.recommended], languageOptions: { globals: globals.node } },
  {
    files: ["**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: { globals: globals.node, parserOptions: { project: "./tsconfig.test.json", tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
      // A `!` stands where the line before it makes sure that there is a value.
      "@typescript-eslint/no-non-null-assertion": "off",
      // tsconfig asks for brackets where a name may be missing.
      "@typescript-eslint/dot-notation": "off",
      "@typescript-eslint/no-floating-promises": ["warn", { allowForKnownSafeCalls: [{ from: "package", package: "node:test", name: ["describe", "it", "test"] }] }],
      "@typescript-eslint/restrict-template-expressions": ["warn", { allowNumber: true, allowBoolean: true }],
      "@typescript-eslint/no-confusing-void-expression": "off",
      "@typescript-eslint/no-dynamic-delete": "off",
      // An empty environment variable, setting or option counts as one that is missing.
      "@typescript-eslint/prefer-nullish-coalescing": ["warn", { ignorePrimitives: { string: true } }],
    },
  },
);

// Presets can enable new rules on upgrades. Keep their options and severity overrides.
export default config.map((entry) => {
  if (!entry.rules) {
    return entry;
  }
  const rules = { ...entry.rules };
  for (const [key, setting] of Object.entries(rules)) {
    const [severity, ...options] = Array.isArray(setting) ? setting : [setting];
    if (severity === 'error' || severity === 2) {
      rules[key] = ['warn', ...options];
    }
  }
  return { ...entry, rules };
});
