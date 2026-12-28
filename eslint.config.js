import js from '@eslint/js'
import reactHooks from 'eslint-plugin-react-hooks'
import { defineConfig, globalIgnores } from 'eslint/config'
import tseslint from 'typescript-eslint'

export default defineConfig(
  globalIgnores(['out/', 'dist/', 'test-results/', 'playwright-report/']),
  js.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.web.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // It writes next to the user's files, so it may only create. See the top of the file.
    files: ['src/main/export.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        ...['node:fs', 'node:fs/promises', 'fs', 'fs/promises'].map((name) => ({
          name,
          allowImportNames: ['BigIntStats', 'FileHandle', 'link', 'lstat', 'mkdir', 'open', 'readdir', 'readFile', 'realpath'],
          message: 'The export only creates files. It must not be able to delete, replace, move or empty one.',
        })),
      ],
      'no-restricted-syntax': [
        'error',
        { selector: "CallExpression[callee.name='open'][arguments.1.value!='wx+']", message: 'The export only opens new files to write.' },
        { selector: "CallExpression[callee.property.name='truncate']", message: 'The export only creates files.' },
      ],
    },
  },
  { files: ['src/renderer/**'], extends: [reactHooks.configs.flat.recommended] },
  {
    files: ['scripts/**'],
    languageOptions: { globals: { process: 'readonly', console: 'readonly' } },
  },
)
