import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fetchPublicHttpUrl } from '../utils/networkSecurity.js';
import type { StorageWriteOptions } from './storage/contracts.js';

const MAX_PART_SIZE = 90 * 1024 * 1024;
type Request = (url: string, init: RequestInit, maxRedirects: number) => Promise<Response>;
type ApiCall = (route: string, init?: RequestInit, signal?: AbortSignal) => Promise<Record<string, unknown>>;

function segments(value: string, encoded = false): string[] {
    const trimmed = value.replace(/^\/+|\/+$/g, '');
    if (!trimmed) return [];
    return trimmed.split('/').map(segment => {
        const decoded = encoded ? decodeURIComponent(segment) : segment;
        if (!decoded || decoded === '.' || decoded === '..' || /[\/\\\u0000-\u001f\u007f]/.test(decoded)) {
            throw new Error('Invalid CF-Pan storage path');
        }
        return decoded;
    });
}
export function parseCfPanWebdavUrl(value: string): { origin: string; root: string } {
    let url: URL;
    try { url = new URL(value); } catch { throw new Error('Invalid CF-Pan WebDAV URL'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
        || !(url.pathname === '/dav' || url.pathname.startsWith('/dav/'))) {
        throw new Error('CF-Pan compatibility requires a public HTTPS WebDAV URL using /dav or /dav/<folder>');
    }
    return { origin: url.origin, root: '/' + segments(url.pathname.slice(4), true).join('/') };
}
function record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
class CfPanApiError extends Error {
    constructor(readonly status: number, operation: string, code?: string) {
        super('CF-Pan ' + operation + ' failed (HTTP ' + status + (code ? ', ' + code : '') + ')');
        this.name = 'CfPanApiError';
    }
}
function transient(error: unknown): boolean {
    return error instanceof CfPanApiError && (error.status === 0 || error.status === 429 || error.status >= 500);
}
function json(body: unknown): RequestInit {
    return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

/** Same user-visible paths as /dav; Google Drive requires sequential parts. */
export class CfPanMultipartClient {
    private readonly origin: string;
    private readonly root: string;
    constructor(
        webdavUrl: string,
        private readonly username: string | undefined,
        private readonly password: string | undefined,
        private readonly timeoutMs: number,
        private readonly request: Request = fetchPublicHttpUrl,
    ) {
        const target = parseCfPanWebdavUrl(webdavUrl);
        this.origin = target.origin;
        this.root = target.root;
        if (typeof username !== 'string' || !username || typeof password !== 'string' || !password) {
            throw new Error('CF-Pan compatibility requires the WebDAV username and password');
        }
    }
    apiPath(remotePath: string): string {
        return '/' + [...segments(this.root), ...segments(remotePath)].join('/');
    }
    private async requestData(route: string, init: RequestInit, signal?: AbortSignal): Promise<Record<string, unknown>> {
        signal?.throwIfAborted();
        const deadline = AbortSignal.timeout(this.timeoutMs);
        const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
        const operation = route.split('?')[0];
        let response: Response;
        try {
            // Fixed origin, DNS-pinned public address, no redirects; never log query tokens or upstream bodies.
            response = await this.request(this.origin + '/api/' + route, { ...init, signal: combined }, 0);
        } catch {
            signal?.throwIfAborted();
            throw new CfPanApiError(0, operation);
        }
        let body: Record<string, unknown> | undefined;
        try { body = record(await response.json()); }
        catch {
            signal?.throwIfAborted();
            throw new CfPanApiError(response.ok ? 502 : response.status, operation);
        }
        const error = record(body?.error);
        const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : undefined;
        const data = record(body?.data);
        if (!response.ok || error || !data) throw new CfPanApiError(response.ok ? 502 : response.status, operation, code);
        return data;
    }
    private async login(signal?: AbortSignal): Promise<string> {
        const result = await this.requestData('auth/login', json({ username: this.username, password: this.password }), signal);
        if (typeof result.token !== 'string' || !result.token) throw new Error('CF-Pan login did not return a token');
        return result.token;
    }
    private async authenticated(signal?: AbortSignal): Promise<ApiCall> {
        let token = await this.login(signal);
        return async (route, init = {}, requestSignal = signal) => {
            const send = () => {
                const headers = new Headers(init.headers);
                headers.set('Authorization', 'Bearer ' + token);
                return this.requestData(route, { ...init, headers }, requestSignal);
            };
            try { return await send(); }
            catch (error) {
                if (!(error instanceof CfPanApiError) || error.status !== 401) throw error;
                token = await this.login(requestSignal);
                return send();
            }
        };
    }
    async probe(signal?: AbortSignal): Promise<void> {
        const call = await this.authenticated(signal);
        const result = await call('fs/get?' + new URLSearchParams({ path: this.root }));
        if (record(result.item)?.isDir !== true) throw new Error('CF-Pan WebDAV root is not a directory');
    }
    private async list(call: ApiCall, parent: string): Promise<{ entries: Record<string, unknown>[]; multipart: boolean }> {
        const result = await call('fs/list?' + new URLSearchParams({ path: parent, refresh: '1' }));
        if (!Array.isArray(result.items)) throw new Error('CF-Pan returned an invalid file listing');
        return { entries: result.items.map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry)),
            multipart: record(result.capabilities)?.multipart === true };
    }
    private async verify(call: ApiCall, parent: string, name: string, size: number, signal?: AbortSignal): Promise<void> {
        for (let attempt = 0; attempt < 3; attempt++) {
            signal?.throwIfAborted();
            const { entries } = await this.list(call, parent);
            const matches = entries.filter(entry => entry.name === name);
            if (matches.length === 1 && matches[0].isDir === false && matches[0].size === size) return;
            if (matches.length > 1 || (matches.length === 1 && (matches[0].isDir !== false || matches[0].size !== size))) {
                throw new Error('CF-Pan upload verification failed: conflicting name or file size');
            }
            if (attempt < 2) await delay(500 * (attempt + 1), undefined, { signal });
        }
        throw new Error('CF-Pan upload verification failed: file not visible');
    }
    async upload(tempPath: string, remotePath: string, size: number, mime: string | undefined, options: StorageWriteOptions = {}): Promise<void> {
        const signal = options.signal;
        const file = await fs.open(tempPath, 'r');
        try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.size !== size || !Number.isSafeInteger(size) || size <= 0) throw new Error('Invalid CF-Pan upload source');
            const target = this.apiPath(remotePath);
            const parent = path.posix.dirname(target);
            const name = path.posix.basename(target);
            if (!name || target === this.root) throw new Error('Invalid CF-Pan upload destination');
            const call = await this.authenticated(signal);
            // A non-final transient failure can restart the session once without downloading Telegram again.
            for (let attempt = 0; attempt < 2; attempt++) {
                signal?.throwIfAborted();
                const listing = await this.list(call, parent);
                if (!listing.multipart) throw new Error('CF-Pan target storage does not support multipart uploads');
                if (listing.entries.some(entry => entry.name === name)) throw new Error('CF-Pan upload target already exists; refusing to overwrite');
                let uploadToken: string | undefined;
                let finalPartStarted = false;
                try {
                    const init = await call('fs/multipart/init', json({ path: target, size, mime: mime || 'application/octet-stream' }));
                    if (typeof init.token !== 'string' || !init.token) throw new Error('CF-Pan did not return an upload token');
                    uploadToken = init.token;
                    const partSize = init.partSize;
                    if (typeof partSize !== 'number' || !Number.isSafeInteger(partSize) || partSize < 1 || partSize > MAX_PART_SIZE) {
                        throw new Error('CF-Pan returned an unsafe multipart part size (maximum 90 MiB)');
                    }
                    const partCount = Math.ceil(size / partSize);
                    if (partCount > 100_000) throw new Error('CF-Pan multipart part count exceeds the client safety limit');
                    const parts: { partNumber: number; etag: string }[] = [];
                    options.onProgress?.(0, size);
                    for (let offset = 0, partNumber = 1; offset < size; offset += partSize, partNumber++) {
                        signal?.throwIfAborted();
                        const length = Math.min(partSize, size - offset);
                        const bytes = new Uint8Array(length);
                        let read = 0;
                        while (read < length) {
                            signal?.throwIfAborted();
                            const result = await file.read(bytes, read, length - read, offset + read);
                            if (!result.bytesRead) throw new Error('CF-Pan upload source ended unexpectedly');
                            read += result.bytesRead;
                        }
                        finalPartStarted = offset + length === size;
                        const result = await call('fs/multipart/part?' + new URLSearchParams({ token: uploadToken, part: String(partNumber) }), {
                            method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(length) }, body: bytes,
                        });
                        if (typeof result.etag !== 'string' || !result.etag) throw new Error('CF-Pan multipart response has no etag');
                        parts.push({ partNumber, etag: result.etag });
                        options.onProgress?.(Math.min(offset + length, size - 1), size);
                    }
                    await call('fs/multipart/complete', json({ token: uploadToken, parts }));
                    await this.verify(call, parent, name, size, signal);
                    signal?.throwIfAborted();
                    options.onProgress?.(size, size);
                    return;
                } catch (error) {
                    // Last part can finalize Google Drive even if the response is lost. Never blindly create a second file.
                    if (finalPartStarted && !signal?.aborted) {
                        try {
                            await this.verify(call, parent, name, size, signal);
                            signal?.throwIfAborted();
                            options.onProgress?.(size, size);
                            return;
                        } catch { /* final state is uncertain */ }
                    }
                    if (uploadToken && !finalPartStarted) {
                        try { await call('fs/multipart/abort', json({ token: uploadToken }), AbortSignal.timeout(15_000)); }
                        catch { /* preserve original failure */ }
                    }
                    signal?.throwIfAborted();
                    if (!finalPartStarted && uploadToken && attempt === 0 && transient(error)) {
                        await delay(1000, undefined, { signal });
                        continue;
                    }
                    if (finalPartStarted) throw new Error('CF-Pan final upload state could not be verified; check the remote path before retrying', { cause: error });
                    throw error;
                }
            }
        } finally { await file.close(); }
    }
}

/** Retain without copying file bytes, outside the managed upload/orphan-cleanup tree. */
export async function retainFailedCfPanUpload(tempPath: string, accountId: string, remotePath: string): Promise<string> {
    const root = path.resolve(process.env.UPLOAD_DIR || './data/uploads', '..', 'cfpan-failed');
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const folder = await fs.mkdtemp(path.join(root, 'upload-'));
    try {
        await fs.link(tempPath, path.join(folder, 'source'));
        await fs.writeFile(path.join(folder, 'metadata.json'), JSON.stringify({
            accountId, remotePath, retainedAt: new Date().toISOString(),
        }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        return folder;
    } catch (error) {
        await fs.rm(folder, { recursive: true, force: true }).catch(() => undefined);
        throw error;
    }
}
