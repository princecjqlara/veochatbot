import { NextRequest } from 'next/server';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
async function boundedBody(request: NextRequest) {
    const reader = request.body?.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) for (;;) {
        const { value, done } = await reader.read();if (done) break;
        size += value.byteLength;
        if (size > 64*1024**2) { await reader.cancel();throw Object.assign(new Error('File too large'), { status:413 }); }
        chunks.push(value);
    }
    const bytes = new Uint8Array(size);let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk,offset);offset += chunk.byteLength; }
    return bytes;
}
async function transfer(request: NextRequest, context: { params: { path: string[] } }) {
    if (process.env.VEO_LOCAL_BACKEND !== 'true') return new Response(null, { status: 404 });
    const parts = context.params.path;
    const download = request.method === 'GET' && parts[0] === 'object' && parts[1] === 'sign';
    const upload = ['POST','PUT'].includes(request.method) && parts.slice(0,3).join('/') === 'object/upload/sign';
    if ((!download && !upload) || !request.nextUrl.searchParams.has('token')) return Response.json({ error: 'Capability required' }, { status: 403 });
    if (Number(request.headers.get('content-length')) > 64*1024**2) return Response.json({ error: 'File too large' }, { status: 413 });
    try {
        const bytes = upload ? await boundedBody(request) : undefined;
        if (bytes && bytes.byteLength > 64*1024**2) return Response.json({ error: 'File too large' }, { status: 413 });
        const url = new URL('http://127.0.0.1:54342/storage/v1/' + parts.map(encodeURIComponent).join('/'));
        url.searchParams.set('token', request.nextUrl.searchParams.get('token')!);
        const headers = new Headers();for (const key of ['content-type','x-upsert']) { const value=request.headers.get(key);if(value)headers.set(key,value); }
        const upstream = await fetch(url, { method: request.method, body: bytes, headers, signal: request.signal, cache: 'no-store' });
        return new Response(upstream.body, { status: upstream.status, headers: { 'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
            'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
    } catch (error: any) { return Response.json({ error: error?.status === 413 ? 'File too large' : 'Local file unavailable' }, { status: error?.status === 413 ? 413 : 503 }); }
}
export { transfer as GET, transfer as POST, transfer as PUT };
