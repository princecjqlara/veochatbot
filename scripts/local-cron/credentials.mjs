import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readJson } from './shared.mjs';

/** Renew an existing CLI login through its own token-rotation implementation.
 * This read-only command never deploys, changes crons or invokes application jobs.
 */
export async function renewCliLogin() {
    const directory = path.join(process.env.APPDATA, 'npm/node_modules/vercel');
    const metadata = await readJson(path.join(directory, 'package.json'));
    const relative = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.vercel;
    if (metadata.name !== 'vercel' || typeof relative !== 'string') throw Error('Installed Vercel CLI is required to renew its login');
    const root = await fs.realpath(directory), executable = await fs.realpath(path.resolve(directory, relative));
    const within = path.relative(root, executable);
    if (within.startsWith('..') || path.isAbsolute(within)) throw Error('Vercel CLI path differs');
    await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [executable, 'whoami', '--no-color'], {
            windowsHide: true, timeout: 15000, stdio: 'ignore',
            env: { ...process.env, CI: '1', NO_COLOR: '1', VERCEL_TELEMETRY_DISABLED: '1', NODE_OPTIONS: '--max-old-space-size=256' }
        });
        child.once('error', () => reject(Error('Vercel login renewal is unavailable')));
        child.once('exit', code => code === 0 ? resolve() : reject(Error('Vercel login renewal failed; project access needs a valid CLI login')));
    });
}

/** A shared renewal avoids rotating the same refresh token concurrently.
 * Non-expiring legacy tokens still work. Permission checks remain fail-closed.
 */
export function createCredentialReader({ read, renew, now = Date.now }) {
    let renewing = null;
    function valid(value) {
        if (!value?.token) throw Error('Vercel CLI login required to check duplicate schedulers');
        if (value.expiresAt == null) return true;
        if (!Number.isFinite(value.expiresAt) || value.expiresAt <= 0) throw Error('Vercel CLI credential expiry is invalid');
        return value.expiresAt * 1000 > now() + 60000;
    }
    return async function credential() {
        const value = await read();
        if (valid(value)) return value.token;
        if (!value.refreshToken) throw Error('Vercel CLI login expired; sign in again');
        if (!renewing) renewing = Promise.resolve().then(async () => {
            await renew();
            const updated = await read();
            if (!valid(updated)) throw Error('Vercel CLI login renewal did not provide a current credential');
            return updated.token;
        }).finally(() => { renewing = null; });
        return renewing;
    };
}

export const credential = createCredentialReader({
    read: () => readJson(path.join(process.env.APPDATA, 'com.vercel.cli/Data/auth.json')),
    renew: renewCliLogin
});
