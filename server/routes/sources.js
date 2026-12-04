const express = require('express');
const fsSync = require('fs');
const fs = require('fs/promises');
const path = require('path');
const { pipeline } = require('stream/promises');
const router = express.Router();
const { sources } = require('../db');
const { getDb } = require('../db/sqlite');
const xtreamApi = require('../services/xtreamApi');
const syncService = require('../services/syncService');
const m3uParser = require('../services/m3uParser');

/**
 * Generate a safe unique filename inside PLAYLISTS_DIR.
 */
function buildManagedPlaylistName(fileName) {
    const baseName = path.basename(fileName || 'playlist.m3u').replace(/[^a-zA-Z0-9._-]/g, '_');
    const safeName = baseName.endsWith('.m3u') || baseName.endsWith('.m3u8') ? baseName : `${baseName}.m3u`;
    return `${Date.now()}-${safeName}`;
}

/**
 * Save uploaded M3U file content to data/playlists and return a local:// reference.
 */
async function saveUploadedPlaylist(fileName, fileContent) {
    if (typeof fileContent !== 'string' || !fileContent.trim()) {
        throw new Error('Uploaded M3U file is empty');
    }
    await fs.mkdir(m3uParser.PLAYLISTS_DIR, { recursive: true });
    const storedName = buildManagedPlaylistName(fileName);
    const targetPath = path.join(m3uParser.PLAYLISTS_DIR, storedName);
    await fs.writeFile(targetPath, fileContent, 'utf8');
    return `local://${storedName}`;
}

/**
 * Remove a managed local:// playlist file if it exists.
 */
async function deleteLocalPlaylistIfManaged(sourceUrl) {
    if (!sourceUrl || typeof sourceUrl !== 'string' || !sourceUrl.startsWith('local://')) {
        return;
    }
    try {
        const filePath = m3uParser.resolveLocalPath(sourceUrl);
        if (filePath) {
            await fs.unlink(filePath);
        }
    } catch (err) {
        if (err.code !== 'ENOENT') {
            console.warn('[Source] Failed to remove local playlist file:', err.message);
        }
    }
}

// Get all sources
router.get('/', async (req, res) => {
    try {
        const allSources = await sources.getAll();
        // Don't expose passwords in list view
        const sanitized = allSources.map(s => ({
            ...s,
            password: s.password ? '••••••••' : null
        }));
        res.json(sanitized);
    } catch (err) {
        console.error('Error getting sources:', err);
        res.status(500).json({ error: 'Failed to get sources' });
    }
});

// Get sync status for all sources
router.get('/status', async (req, res) => {
    try {
        const { getDb } = require('../db/sqlite');
        const db = getDb();
        const statuses = db.prepare('SELECT * FROM sync_status').all();
        res.json(statuses);
    } catch (err) {
        console.error('Error getting sync status:', err);
        res.status(500).json({ error: 'Failed to get sync status' });
    }
});

// Get sources by type
router.get('/type/:type', async (req, res) => {
    try {
        const typeSources = await sources.getByType(req.params.type);
        res.json(typeSources);
    } catch (err) {
        console.error('Error getting sources by type:', err);
        res.status(500).json({ error: 'Failed to get sources' });
    }
});

// Get single source
router.get('/:id', async (req, res) => {
    try {
        const source = await sources.getById(req.params.id);
        if (!source) {
            return res.status(404).json({ error: 'Source not found' });
        }
        res.json(source);
    } catch (err) {
        console.error('Error getting source:', err);
        res.status(500).json({ error: 'Failed to get source' });
    }
});

// Stream-upload an M3U file directly to data/playlists (handles large 100MB+ files without JSON limits)
router.post('/upload-m3u', async (req, res) => {
    try {
        const rawName = req.headers['x-file-name']
            ? decodeURIComponent(String(req.headers['x-file-name']))
            : 'playlist.m3u';
        await fs.mkdir(m3uParser.PLAYLISTS_DIR, { recursive: true });
        const storedName = buildManagedPlaylistName(rawName);
        const targetPath = path.join(m3uParser.PLAYLISTS_DIR, storedName);

        await pipeline(req, fsSync.createWriteStream(targetPath));

        const stat = await fs.stat(targetPath);
        if (stat.size === 0) {
            await fs.unlink(targetPath).catch(() => {});
            return res.status(400).json({ error: 'Uploaded M3U file is empty' });
        }

        res.status(201).json({ url: `local://${storedName}`, size: stat.size });
    } catch (err) {
        console.error('Error streaming M3U upload:', err);
        res.status(500).json({ error: 'Failed to upload M3U file' });
    }
});

// Create source
router.post('/', async (req, res) => {
    try {
        const { type, name, url, username, password, fileContent, fileName } = req.body;

        if (!type || !name || (!url && !(type === 'm3u' && fileContent))) {
            return res.status(400).json({ error: 'Type, name, and URL or file are required' });
        }

        if (!['xtream', 'm3u', 'epg'].includes(type)) {
            return res.status(400).json({ error: 'Invalid source type' });
        }

        let resolvedUrl = url;
        if (type === 'm3u' && fileContent) {
            resolvedUrl = await saveUploadedPlaylist(fileName, fileContent);
        }

        const source = await sources.create({ type, name, url: resolvedUrl, username, password });
        // Trigger Sync
        syncService.syncSource(source.id).catch(console.error);
        res.status(201).json(source);
    } catch (err) {
        console.error('Error creating source:', err);
        res.status(500).json({ error: 'Failed to create source' });
    }
});

// Update source
router.put('/:id', async (req, res) => {
    try {
        const existing = await sources.getById(req.params.id);
        if (!existing) {
            return res.status(404).json({ error: 'Source not found' });
        }

        const { name, url, username, password, fileContent, fileName } = req.body;
        let nextUrl = url || existing.url;
        if (existing.type === 'm3u' && fileContent) {
            nextUrl = await saveUploadedPlaylist(fileName, fileContent);
        }

        const updated = await sources.update(req.params.id, {
            name: name || existing.name,
            url: nextUrl,
            username: username !== undefined ? username : existing.username,
            password: password !== undefined ? password : existing.password
        });

        if (nextUrl !== existing.url) {
            await deleteLocalPlaylistIfManaged(existing.url);
        }

        // Trigger Sync (if critical fields changed? safely just trigger it)
        syncService.syncSource(parseInt(req.params.id)).catch(console.error);
        res.json(updated);
    } catch (err) {
        console.error('Error updating source:', err);
        res.status(500).json({ error: 'Failed to update source' });
    }
});

// Delete source
router.delete('/:id', async (req, res) => {
    try {
        const sourceId = parseInt(req.params.id);
        const existing = await sources.getById(sourceId);
        if (!existing) {
            return res.status(404).json({ error: 'Source not found' });
        }

        // Cascade delete: Clean up SQLite data for this source
        const db = getDb();
        const deleteCategories = db.prepare('DELETE FROM categories WHERE source_id = ?');
        const deleteItems = db.prepare('DELETE FROM playlist_items WHERE source_id = ?');
        const deleteEpg = db.prepare('DELETE FROM epg_programs WHERE source_id = ?');
        const deleteSyncStatus = db.prepare('DELETE FROM sync_status WHERE source_id = ?');

        const catResult = deleteCategories.run(sourceId);
        const itemResult = deleteItems.run(sourceId);
        const epgResult = deleteEpg.run(sourceId);
        deleteSyncStatus.run(sourceId);

        console.log(`[Source] Cascade delete for source ${sourceId}: ${catResult.changes} categories, ${itemResult.changes} items, ${epgResult.changes} EPG programs`);

        // Delete source config and related hidden items (favorites handled by db.js)
        await sources.delete(sourceId);
        await deleteLocalPlaylistIfManaged(existing.url);

        res.json({ success: true });
    } catch (err) {
        console.error('Error deleting source:', err);
        res.status(500).json({ error: 'Failed to delete source' });
    }
});

// Toggle source enabled/disabled
router.post('/:id/toggle', async (req, res) => {
    try {
        const updated = await sources.toggleEnabled(req.params.id);
        if (!updated) {
            return res.status(404).json({ error: 'Source not found' });
        }

        // If enabled, trigger sync
        if (updated.enabled) {
            syncService.syncSource(parseInt(req.params.id)).catch(console.error);
        }

        res.json(updated);
    } catch (err) {
        console.error('Error toggling source:', err);
        res.status(500).json({ error: 'Failed to toggle source' });
    }
});

// Manual Sync
router.post('/:id/sync', async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const source = await sources.getById(id);
        if (!source) return res.status(404).json({ error: 'Source not found' });

        // Trigger sync (async)
        syncService.syncSource(id).catch(console.error);

        res.json({ success: true, message: 'Sync started' });
    } catch (err) {
        console.error('Error starting sync:', err);
        res.status(500).json({ error: 'Failed to start sync' });
    }
});

// Test source connection
router.post('/:id/test', async (req, res) => {
    try {
        const source = await sources.getById(req.params.id);
        if (!source) {
            return res.status(404).json({ error: 'Source not found' });
        }

        if (source.type === 'xtream') {
            const result = await xtreamApi.authenticate(source.url, source.username, source.password);
            res.json({ success: true, data: result });
        } else if (source.type === 'm3u') {
            const isValid = await m3uParser.validateM3u(source.url);
            res.json({ success: isValid, message: isValid ? 'Valid M3U playlist' : 'Invalid M3U format' });
        } else if (source.type === 'epg') {
            const response = await fetch(source.url);
            const text = await response.text();
            const isValid = text.includes('<tv') || text.includes('<?xml');
            res.json({ success: isValid, message: isValid ? 'Valid EPG XML' : 'Invalid EPG format' });
        }
    } catch (err) {
        console.error('Error testing source:', err);
        res.json({ success: false, error: err.message });
    }
});

// Estimate M3U playlist size (for large playlist warning)
const M3U_LARGE_THRESHOLD = 50000;

// Estimate by URL or uploaded file content (for new sources before creation)
router.post('/estimate', async (req, res) => {
    try {
        const { url, type, fileContent } = req.body;

        if (!url && !fileContent) {
            return res.status(400).json({ error: 'URL or fileContent is required' });
        }

        // Only M3U sources need estimation
        if (type !== 'm3u') {
            return res.json({ count: 0, needsWarning: false, threshold: M3U_LARGE_THRESHOLD });
        }

        console.log(`[Sources] Estimating M3U size...`);
        const count = fileContent
            ? m3uParser.countEntriesFromText(fileContent)
            : await m3uParser.countEntries(url);
        console.log(`[Sources] M3U estimate: ${count} entries`);

        res.json({
            count,
            needsWarning: count > M3U_LARGE_THRESHOLD,
            threshold: M3U_LARGE_THRESHOLD
        });
    } catch (err) {
        console.error('Error estimating M3U size:', err);
        res.status(500).json({ error: 'Failed to estimate playlist size', message: err.message });
    }
});

// Estimate by source ID (for existing sources)
router.get('/:id/estimate', async (req, res) => {
    try {
        const source = await sources.getById(req.params.id);
        if (!source) {
            return res.status(404).json({ error: 'Source not found' });
        }

        // Only M3U sources need estimation
        if (source.type !== 'm3u') {
            return res.json({ count: 0, needsWarning: false, threshold: M3U_LARGE_THRESHOLD });
        }

        console.log(`[Sources] Estimating M3U size for ${source.name}...`);
        const count = await m3uParser.countEntries(source.url);
        console.log(`[Sources] M3U estimate: ${count} entries`);

        res.json({
            count,
            needsWarning: count > M3U_LARGE_THRESHOLD,
            threshold: M3U_LARGE_THRESHOLD
        });
    } catch (err) {
        console.error('Error estimating M3U size:', err);
        res.status(500).json({ error: 'Failed to estimate playlist size', message: err.message });
    }
});

// Global Sync - sync all enabled sources
router.post('/sync-all', async (req, res) => {
    try {
        // Trigger global sync (async - don't wait for completion)
        syncService.syncAll().catch(console.error);
        res.json({ success: true, message: 'Global sync started' });
    } catch (err) {
        console.error('Error starting global sync:', err);
        res.status(500).json({ error: 'Failed to start global sync' });
    }
});

module.exports = router;

