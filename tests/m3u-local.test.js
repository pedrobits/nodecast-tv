const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const express = require('express');

const m3uParser = require('../server/services/m3uParser');
const db = require('../server/db');
const syncService = require('../server/services/syncService');
const { getDb } = require('../server/db/sqlite');

const SAMPLE_M3U = `#EXTM3U
#EXTINF:-1 tvg-id="ch1" tvg-logo="http://example.com/1.png" group-title="News",Channel One
http://example.com/live/1.m3u8
#EXTINF:-1 tvg-id="ch2" group-title="Sports",Channel Two
http://example.com/live/2.m3u8
`;

test('m3uParser supports local file paths and file:// URLs', async (t) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nodecast-m3u-'));
    const filePath = path.join(tmpDir, 'sample.m3u');
    await fs.writeFile(filePath, SAMPLE_M3U, 'utf8');
    t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

    // Direct path
    const parsedFromPath = await m3uParser.fetchAndParse(filePath);
    assert.equal(parsedFromPath.channels.length, 2);
    assert.equal(parsedFromPath.channels[0].name, 'Channel One');
    assert.deepEqual(parsedFromPath.groups.map(g => g.name), ['News', 'Sports']);

    // file:// URL + streaming
    const fileUrl = pathToFileURL(filePath).href;
    const streamed = [];
    for await (const batch of m3uParser.fetchAndParseStreaming(fileUrl, 1)) {
        streamed.push(...batch.channels);
    }
    assert.equal(streamed.length, 2);
    assert.equal(streamed[1].name, 'Channel Two');

    // countEntries, countEntriesFromText & validateM3u
    assert.equal(await m3uParser.countEntries(filePath), 2);
    assert.equal(m3uParser.countEntriesFromText(SAMPLE_M3U), 2);
    assert.equal(await m3uParser.validateM3u(fileUrl), true);
});

test('sources API supports M3U file upload, estimate, test, and cleanup on delete', async (t) => {
    const storedSources = new Map();
    let nextId = 9000;

    const origCreate = db.sources.create;
    const origGetById = db.sources.getById;
    const origDelete = db.sources.delete;
    const origSyncSource = syncService.syncSource;

    db.sources.create = async (data) => {
        const id = nextId++;
        const record = { id, enabled: true, ...data };
        storedSources.set(id, record);
        return record;
    };
    db.sources.getById = async (id) => storedSources.get(Number(id)) || null;
    db.sources.delete = async (id) => storedSources.delete(Number(id));
    syncService.syncSource = async () => {};

    // Ensure SQLite tables exist for cascade delete in DELETE /api/sources/:id
    getDb();

    t.after(() => {
        db.sources.create = origCreate;
        db.sources.getById = origGetById;
        db.sources.delete = origDelete;
        syncService.syncSource = origSyncSource;
    });

    const app = express();
    app.use(express.json({ limit: '50mb' }));
    app.use('/api/sources', require('../server/routes/sources'));

    const server = await new Promise((resolve, reject) => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
        listener.on('error', reject);
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));

    const baseUrl = `http://127.0.0.1:${server.address().port}/api/sources`;

    // Estimate from fileContent
    const estRes = await fetch(`${baseUrl}/estimate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'm3u', fileContent: SAMPLE_M3U })
    });
    assert.equal(estRes.status, 200);
    const estBody = await estRes.json();
    assert.equal(estBody.count, 2);
    assert.equal(estBody.needsWarning, false);

    // Create source from uploaded file
    const createRes = await fetch(baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            type: 'm3u',
            name: 'Local TV',
            fileName: 'tv_channels.m3u',
            fileContent: SAMPLE_M3U
        })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.ok(created.url.startsWith('local://'));

    const savedPath = m3uParser.resolveLocalPath(created.url);
    const savedText = await fs.readFile(savedPath, 'utf8');
    assert.equal(savedText, SAMPLE_M3U);

    // Test connection on local:// source
    const testRes = await fetch(`${baseUrl}/${created.id}/test`, { method: 'POST' });
    assert.equal(testRes.status, 200);
    const testBody = await testRes.json();
    assert.equal(testBody.success, true);

    // Delete source and verify managed file is removed
    const delRes = await fetch(`${baseUrl}/${created.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    await assert.rejects(() => fs.access(savedPath));

    // Stream upload via /upload-m3u
    const streamRes = await fetch(`${baseUrl}/upload-m3u`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/octet-stream',
            'X-File-Name': encodeURIComponent('tv_channels_983271103_plus.m3u')
        },
        body: SAMPLE_M3U
    });
    assert.equal(streamRes.status, 201);
    const streamBody = await streamRes.json();
    assert.ok(streamBody.url.startsWith('local://'));
    assert.equal(streamBody.size, Buffer.byteLength(SAMPLE_M3U, 'utf8'));
    const streamedPath = m3uParser.resolveLocalPath(streamBody.url);
    assert.equal(await fs.readFile(streamedPath, 'utf8'), SAMPLE_M3U);
    await fs.unlink(streamedPath);
});
