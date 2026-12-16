import { FlatCompat } from '@eslint/eslintrc';
import { createRequire } from 'node:module';

// Keep Next's rules and project-specific overrides in one place.
const require = createRequire(import.meta.url);
const compat = new FlatCompat({ baseDirectory: import.meta.dirname });
export default compat.config(require('./.eslintrc.json'));
