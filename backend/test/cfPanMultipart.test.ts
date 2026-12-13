import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CfPanMultipartClient, parseCfPanWebdavUrl, retainFailedCfPanUpload } from '../src/services/cfPanMultipart.js';
import { normalizeCfPanMultipartConfig } from '../src/utils/cfPanConfig.js';

const response = (data: object, status = 200) => Response.json(status === 200 ? { data } : { error: { code: 'UPSTREAM' } }, { status });
function fixture(options: { failFirstPart?: boolean; failFinal?: boolean; finalWasCommitted?: boolean; wrongSize?: boolean; unsupported?: boolean; unauthorized?: boolean } = {}) {
    const chunks: number[] = [];
    let sessions = 0, aborts = 0, logins = 0;
    let uploaded = false, failed = false;
    const client = new CfPanMultipartClient('https://pan.example.com/dav/Google%20Drive/Telegram/', 'user', 'secret', 3000,
        async (raw, init, redirects) => {
            const url = new URL(raw);
            assert.equal(url.origin, 'https://pan.example.com');
            assert.equal(redirects, 0);
            if (url.pathname.endsWith('/auth/login')) { logins++; return response({ token: 'token' + logins }); }
            assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer token' + logins);
            if (url.pathname.endsWith('/fs/list')) {
                assert.equal(url.searchParams.get('path'), '/Google Drive/Telegram/folder');
                assert.equal(url.searchParams.get('refresh'), '1');
                return response({ capabilities: { multipart: !options.unsupported }, items: uploaded ? [{ name: 'file.bin', isDir: false, size: options.wrongSize ? 8 : 9 }] : [] });
            }
            if (url.pathname.endsWith('/multipart/init')) {
                sessions++;
                assert.deepEqual(JSON.parse(String(init.body)), { path: '/Google Drive/Telegram/folder/file.bin', size: 9, mime: 'application/octet-stream' });
                return response({ token: 'session' + sessions, partSize: 4 });
            }
            if (url.pathname.endsWith('/multipart/part')) {
                const part = Number(url.searchParams.get('part'));
                assert.equal(url.searchParams.get('token'), 'session' + sessions);
                assert.equal(init.method, 'PUT');
                const bytes = init.body as Uint8Array;
                assert.equal(new Headers(init.headers).get('Content-Length'), String(bytes.length));
                assert.deepEqual([...bytes], part === 1 ? [1,2,3,4] : part === 2 ? [5,6,7,8] : [9]);
                chunks.push(part);
                if (options.unauthorized && !failed) { failed = true; return response({}, 401); }
                if (options.failFirstPart && !failed) { failed = true; return response({}, 502); }
                if (part === 3) {
                    uploaded = !options.failFinal || Boolean(options.finalWasCommitted);
                    if (options.failFinal) return response({}, 502);
                }
                return response({ etag: String(part) });
            }
            if (url.pathname.endsWith('/multipart/complete')) {
                assert.deepEqual(JSON.parse(String(init.body)).parts, [1,2,3].map(partNumber => ({ partNumber, etag: String(partNumber) })));
                return response({});
            }
            if (url.pathname.endsWith('/multipart/abort')) { aborts++; return response({}); }
            throw new Error('Unexpected request');
        });
    return { client, chunks, stats: () => ({ sessions, aborts, logins }) };
}
async function withFile(fn: (file: string) => Promise<void>) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cfpan-test-'));
    try {
        const file = path.join(dir, 'source');
        await fs.writeFile(file, Buffer.from([1,2,3,4,5,6,7,8,9]));
        await fn(file);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
test('config defaults, threshold bounds and same-origin path decoding', () => {
    assert.deepEqual(normalizeCfPanMultipartConfig(), { enabled: false, thresholdMiB: 90, retainFailed: true });
    assert.throws(() => normalizeCfPanMultipartConfig({ enabled: true, thresholdMiB: 91, retainFailed: true }));
    assert.deepEqual(parseCfPanWebdavUrl('https://pan.example.com/dav/Google%20Drive/'), { origin: 'https://pan.example.com', root: '/Google Drive' });
    for (const url of ['http://pan.example.com/dav', 'https://u:p@pan.example.com/dav', 'https://pan.example.com/dav?token=x', 'https://pan.example.com/dav/%2f', 'https://pan.example.com/other']) {
        assert.throws(() => parseCfPanWebdavUrl(url));
    }
});
test('uploads sequentially with exact content-length and verifies size', async () => {
    await withFile(async file => {
        const f = fixture();
        const progress: number[] = [];
        await f.client.upload(file, 'folder/file.bin', 9, undefined, { onProgress: n => progress.push(n) });
        assert.deepEqual(f.chunks, [1,2,3]);
        assert.deepEqual(progress, [0,4,8,8,9]);
        assert.deepEqual(f.stats(), { sessions: 1, aborts: 0, logins: 1 });
    });
});
test('refreshes authentication once', async () => {
    await withFile(async file => {
        const f = fixture({ unauthorized: true });
        await f.client.upload(file, 'folder/file.bin', 9, undefined);
        assert.deepEqual(f.chunks, [1,1,2,3]);
        assert.deepEqual(f.stats(), { sessions: 1, aborts: 0, logins: 2 });
    });
});
test('restarts an unfinalized session once using the same source', async () => {
    await withFile(async file => {
        const f = fixture({ failFirstPart: true });
        await f.client.upload(file, 'folder/file.bin', 9, undefined);
        assert.deepEqual(f.chunks, [1,1,2,3]);
        assert.deepEqual(f.stats(), { sessions: 2, aborts: 1, logins: 1 });
    });
});
test('ambiguous final part never creates a second upload session', async () => {
    await withFile(async file => {
        const f = fixture({ failFinal: true, finalWasCommitted: true });
        await f.client.upload(file, 'folder/file.bin', 9, undefined);
        assert.equal(f.stats().sessions, 1);
        const missing = fixture({ failFinal: true });
        await assert.rejects(missing.client.upload(file, 'folder/file.bin', 9, undefined), /could not be verified/);
        assert.equal(missing.stats().sessions, 1);
        const wrong = fixture({ wrongSize: true });
        await assert.rejects(wrong.client.upload(file, 'folder/file.bin', 9, undefined), /could not be verified/);
        assert.equal(wrong.stats().sessions, 1);
    });
});
test('unsupported storage fails before creating a multipart session', async () => {
    await withFile(async file => {
        const f = fixture({ unsupported: true });
        await assert.rejects(f.client.upload(file, 'folder/file.bin', 9, undefined), /does not support/);
        assert.equal(f.stats().sessions, 0);
    });
});
test('retained source survives original-file cleanup', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cfpan-retain-'));
    const previous = process.env.UPLOAD_DIR;
    try {
        process.env.UPLOAD_DIR = path.join(dir, 'uploads');
        await fs.mkdir(process.env.UPLOAD_DIR);
        const original = path.join(process.env.UPLOAD_DIR, 'source');
        await fs.writeFile(original, 'recover me');
        const saved = await retainFailedCfPanUpload(original, 'account', 'folder/file');
        await fs.unlink(original);
        assert.equal(await fs.readFile(path.join(saved, 'source'), 'utf8'), 'recover me');
        assert.equal(JSON.parse(await fs.readFile(path.join(saved, 'metadata.json'), 'utf8')).remotePath, 'folder/file');
    } finally {
        if (previous === undefined) delete process.env.UPLOAD_DIR;
        else process.env.UPLOAD_DIR = previous;
        await fs.rm(dir, { recursive: true, force: true });
    }
});
