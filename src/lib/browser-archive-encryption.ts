import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

function archiveKey(actor: string, tenant: string) {
    const secret = process.env.NEXTAUTH_SECRET;
    if (!secret) throw Error('Workspace encryption unavailable');
    return Buffer.from(hkdfSync('sha256', secret, tenant, 'veo-browser-archive-v1:' + actor, 32));
}

export function sealArchive(bytes: Buffer, actor: string, tenant: string, id: string) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', archiveKey(actor, tenant), nonce);
    cipher.setAAD(Buffer.from(id));
    const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
}

export function restoreBrowserCopy(packet: Buffer, actor: string, tenant: string, id: string) {
    const decipher = createDecipheriv('aes-256-gcm', archiveKey(actor, tenant), packet.subarray(0, 12));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(packet.subarray(12, 28));
    return Buffer.concat([decipher.update(packet.subarray(28)), decipher.final()]);
}
