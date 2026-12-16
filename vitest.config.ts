import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
    esbuild: { jsx: 'automatic' },
    resolve: {
        alias: {
            '@': path.resolve(__dirname, './src')
        }
    },
    test: {
        environment: 'node',
        include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'scripts/**/*.test.mjs'],
        exclude: ['node_modules/**', 'scripts/event-archive-local.test.mjs', 'scripts/event-archive-pilot.test.mjs', 'scripts/laptop-event-archives.test.mjs']
    }
});
