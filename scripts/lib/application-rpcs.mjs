import fs from 'node:fs';
import path from 'node:path';

export function applicationRpcs(files = fs.readdirSync('src', { recursive: true }).map(file => path.join('src',file))) {
    const calls = new Set();
    const wrappedCalls = new Set();

    for (const file of files.filter(name => /\.(?:[jt]sx?|mjs)$/.test(name) && !name.includes('.test.'))) {
        const source = fs.readFileSync(file, 'utf8');
        for (const match of source.matchAll(/\.rpc\(\s*['"](\w+)['"]/g)) calls.add(match[1]);
        // The report, calendar and archive helpers take the client first.
        for (const match of source.matchAll(/\b(?:readVeoRpc|rpcRead|rpc)\(\s*(?:\w+|getSupabaseAdmin\([^()]*\))\s*,\s*['"](\w+)['"]/g)) {
            wrappedCalls.add(match[1]);
        }
    }
    const wrapperOnly = [...wrappedCalls].filter(name => !calls.has(name)).sort();
    for (const name of wrapperOnly) calls.add(name);
    return { calls, wrapperOnly };
}
