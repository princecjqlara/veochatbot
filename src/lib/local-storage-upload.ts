import { createHash } from 'node:crypto';

const maxBytes = 64 * 1024 ** 2;

// A middleware replay can end normally even after dropping the tail of a file.
// Do not publish any bytes until the complete signed upload has arrived.
export async function localUpload(request: Request): Promise<Uint8Array<ArrayBuffer> | Response> {
    const reject = (status: number, error: string) => Response.json({ error }, { status });
    const length = request.headers.get('content-length');
    if (length === null) return reject(411, 'Content-Length required');
    if (!/^\d+$/.test(length) || Number(length) === 0) return reject(400, 'Invalid upload length');
    const expected = Number(length);
    if (expected > maxBytes) return reject(413, 'File too large');
    const reader = request.body?.getReader();
    if (!reader) return reject(400, 'Missing upload');
    const bytes = new Uint8Array(expected);
    let offset = 0;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            if (offset + value.byteLength > expected) {
                await reader.cancel().catch(() => {});
                return reject(400, 'Upload length mismatch');
            }
            bytes.set(value, offset);
            offset += value.byteLength;
        }
    } finally {
        reader.releaseLock();
    }
    if (offset !== expected) return reject(400, 'Incomplete upload');
    const sha = request.headers.get('x-content-sha256');
    if (sha !== null && createHash('sha256').update(bytes).digest('hex') !== sha.toLowerCase()) {
        return reject(400, 'Upload checksum mismatch');
    }
    return bytes;
}
