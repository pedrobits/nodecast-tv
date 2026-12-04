/**
 * M3U Playlist Parser (Streaming)
 * Parses EXTM3U format playlists and extracts channel information line-by-line
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { Readable } = require('stream');
const { fileURLToPath } = require('url');

const PLAYLISTS_DIR = path.resolve(__dirname, '..', '..', 'data', 'playlists');

/**
 * Resolve a local M3U reference (`local://...`, `file://...`, or filesystem path)
 * to an absolute file path, or return null if the input is an HTTP(S) URL.
 * @param {string} sourceUrl
 * @returns {string|null}
 */
function resolveLocalPath(sourceUrl) {
    if (!sourceUrl || typeof sourceUrl !== 'string') return null;
    const trimmed = sourceUrl.trim();

    if (/^https?:\/\//i.test(trimmed)) {
        return null;
    }

    if (trimmed.startsWith('local://')) {
        const filename = path.basename(trimmed.slice('local://'.length));
        if (!filename || filename === '.' || filename === '..') {
            throw new Error('Invalid local playlist reference');
        }
        return path.join(PLAYLISTS_DIR, filename);
    }

    if (trimmed.startsWith('file://')) {
        return fileURLToPath(trimmed);
    }

    if (trimmed === '~' || trimmed.startsWith('~/')) {
        return path.join(os.homedir(), trimmed.slice(2));
    }

    return path.resolve(trimmed);
}

/**
 * Open a Node.js Readable stream for either an HTTP(S) URL or a local file.
 * @param {string} sourceUrl
 * @param {Object} [fetchOptions]
 * @returns {Promise<Readable>}
 */
async function openM3uStream(sourceUrl, fetchOptions = {}) {
    const localPath = resolveLocalPath(sourceUrl);
    if (localPath) {
        await fs.promises.access(localPath, fs.constants.R_OK);
        return fs.createReadStream(localPath, { encoding: 'utf8' });
    }

    const response = await fetch(sourceUrl, fetchOptions);
    if (!response.ok) {
        throw new Error(`Failed to fetch M3U: ${response.status} ${response.statusText}`);
    }

    if (response.body && typeof response.body.pipe === 'function') {
        return response.body;
    }
    if (response.body) {
        return Readable.fromWeb(response.body);
    }
    return Readable.from([]);
}

/**
 * Generate a simple stable ID from name and group
 * @param {string} name - Channel name
 * @param {string} group - Group title
 * @returns {string} Stable ID
 */
function generateStableId(name, group) {
    const str = `${name || 'unknown'}:${group || 'unknown'}`;
    // Simple hash function
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash = hash & hash; // Convert to 32bit integer
    }
    return `m3u_${Math.abs(hash).toString(36)}`;
}

/**
 * Parse EXTINF line and extract attributes
 * @param {string} line - EXTINF line
 * @returns {Object} Parsed channel info
 */
function parseExtinf(line) {
    const info = {
        duration: -1,
        tvgId: null,
        tvgName: null,
        tvgLogo: null,
        groupTitle: null,
        name: null
    };

    // Extract duration and rest
    const match = line.match(/#EXTINF:(-?\d+\.?\d*)\s*(.*)/);
    if (!match) return info;

    info.duration = parseFloat(match[1]);
    const rest = match[2];

    // Extract attributes using regex
    const attrPatterns = {
        tvgId: /tvg-id="([^"]*)"/i,
        tvgName: /tvg-name="([^"]*)"/i,
        tvgLogo: /tvg-logo="([^"]*)"/i,
        groupTitle: /group-title="([^"]*)"/i
    };

    for (const [key, pattern] of Object.entries(attrPatterns)) {
        const attrMatch = rest.match(pattern);
        if (attrMatch) {
            info[key] = attrMatch[1];
        }
    }

    // Extract channel name (after the comma)
    const commaIndex = rest.lastIndexOf(',');
    if (commaIndex !== -1) {
        info.name = rest.substring(commaIndex + 1).trim();
    } else {
        // Fallback: use tvg-name or the whole rest
        info.name = info.tvgName || rest.trim();
    }

    // Generate ID if not present
    if (!info.tvgId) {
        info.tvgId = info.name ? info.name.toLowerCase().replace(/\s+/g, '_') : `channel_${Date.now()}`;
    }

    return info;
}

/**
 * Parse M3U content (Stream or String)
 * @param {Readable|string} input - M3U content as Stream or String
 * @returns {Promise<{ channels: Array, groups: Array }>}
 */
async function parse(input) {
    const channels = [];
    const groupsSet = new Set();
    let currentInfo = null;
    let currentGroup = null;

    let lines;

    if (typeof input === 'string') {
        // Handle string input directly
        lines = input.split(/\r?\n/);
    } else {
        // Handle stream input
        const rl = readline.createInterface({
            input: input,
            crlfDelay: Infinity
        });
        lines = rl;
    }

    for await (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        if (trimmed.startsWith('#EXTINF:')) {
            // Parse EXTINF line
            currentInfo = parseExtinf(trimmed);
            if (currentInfo.groupTitle) {
                groupsSet.add(currentInfo.groupTitle);
                currentGroup = currentInfo.groupTitle;
            }
        } else if (trimmed.startsWith('#EXTGRP:')) {
            // Parse EXTGRP line (alternative group specification)
            currentGroup = trimmed.substring(8).trim();
            groupsSet.add(currentGroup);
            if (currentInfo) {
                currentInfo.groupTitle = currentGroup;
            }
        } else if (!trimmed.startsWith('#')) {
            // This is a stream URL
            if (currentInfo) {
                const groupTitle = currentInfo.groupTitle || currentGroup || 'Uncategorized';
                // Generate a stable ID: use tvgId if present, otherwise hash name+group
                const stableId = currentInfo.tvgId || generateStableId(currentInfo.name, groupTitle);

                channels.push({
                    ...currentInfo,
                    id: stableId,
                    url: trimmed,
                    groupTitle: groupTitle
                });
                currentInfo = null;
            }
        }
    }

    // Convert groups to array of objects
    const groups = Array.from(groupsSet).map((name, index) => ({
        id: `group_${index}`,
        name,
        channelCount: channels.filter(c => c.groupTitle === name).length
    }));

    return { channels, groups };
}

/**
 * Fetch and parse M3U from URL
 * @param {string} url - M3U playlist URL
 * @returns {Promise<{ channels: Array, groups: Array }>}
 */
async function fetchAndParse(url) {
    const stream = await openM3uStream(url);
    return parse(stream);
}

/**
 * Parse M3U content as a streaming async generator (memory-efficient)
 * Yields batches of channels to avoid loading entire playlist into memory.
 * 
 * @param {Readable|string} input - M3U content as Stream or String
 * @param {number} batchSize - Number of channels per batch (default: 500)
 * @yields {{ channels: Array, groups: Set, isLast: boolean }}
 */
async function* parseStreaming(input, batchSize = 500) {
    const groupsSet = new Set();
    let currentInfo = null;
    let currentGroup = null;
    let batch = [];

    let lines;
    if (typeof input === 'string') {
        lines = input.split(/\r?\n/);
    } else {
        const rl = readline.createInterface({
            input: input,
            crlfDelay: Infinity
        });
        lines = rl;
    }

    for await (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        if (trimmed.startsWith('#EXTINF:')) {
            currentInfo = parseExtinf(trimmed);
            if (currentInfo.groupTitle) {
                groupsSet.add(currentInfo.groupTitle);
                currentGroup = currentInfo.groupTitle;
            }
        } else if (trimmed.startsWith('#EXTGRP:')) {
            currentGroup = trimmed.substring(8).trim();
            groupsSet.add(currentGroup);
            if (currentInfo) {
                currentInfo.groupTitle = currentGroup;
            }
        } else if (!trimmed.startsWith('#')) {
            if (currentInfo) {
                const groupTitle = currentInfo.groupTitle || currentGroup || 'Uncategorized';
                const stableId = currentInfo.tvgId || generateStableId(currentInfo.name, groupTitle);

                batch.push({
                    ...currentInfo,
                    id: stableId,
                    url: trimmed,
                    groupTitle: groupTitle
                });
                currentInfo = null;

                // Yield batch when full
                if (batch.length >= batchSize) {
                    yield { channels: batch, groups: groupsSet, isLast: false };
                    batch = [];
                }
            }
        }
    }

    // Yield remaining channels
    if (batch.length > 0) {
        yield { channels: batch, groups: groupsSet, isLast: true };
    } else {
        // Yield empty final batch with isLast=true so caller knows we're done
        yield { channels: [], groups: groupsSet, isLast: true };
    }
}

/**
 * Fetch and parse M3U from URL as streaming async generator (memory-efficient)
 * @param {string} url - M3U playlist URL
 * @param {number} batchSize - Number of channels per batch
 * @yields {{ channels: Array, groups: Set, isLast: boolean }}
 */
async function* fetchAndParseStreaming(url, batchSize = 500) {
    const stream = await openM3uStream(url);
    yield* parseStreaming(stream, batchSize);
}

/**
 * Count #EXTINF entries from raw M3U text.
 * @param {string} text
 * @returns {number}
 */
function countEntriesFromText(text) {
    if (!text || typeof text !== 'string') return 0;
    let count = 0;
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
        if (line.startsWith('#EXTINF:')) {
            count++;
        }
    }
    return count;
}

/**
 * Fast count of entries in an M3U playlist (for size estimation)
 * Streams the file or URL and counts #EXTINF lines without full parsing
 * @param {string} url - URL or local path of the M3U playlist
 * @returns {Promise<number>} Number of entries
 */
async function countEntries(url) {
    const stream = await openM3uStream(url, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
    });

    return new Promise((resolve, reject) => {
        let count = 0;
        const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

        rl.on('line', (line) => {
            if (line.startsWith('#EXTINF:')) {
                count++;
            }
        });

        rl.on('close', () => resolve(count));
        rl.on('error', reject);
    });
}

/**
 * Validate whether an M3U URL or local file contains an #EXTM3U header.
 * @param {string} url
 * @returns {Promise<boolean>}
 */
async function validateM3u(url) {
    const stream = await openM3uStream(url);
    return new Promise((resolve, reject) => {
        let found = false;
        const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
        rl.on('line', (line) => {
            if (line.includes('#EXTM3U')) {
                found = true;
                rl.close();
                stream.destroy();
            }
        });
        rl.on('close', () => resolve(found));
        rl.on('error', (err) => {
            if (found) resolve(true);
            else reject(err);
        });
    });
}

module.exports = {
    PLAYLISTS_DIR,
    resolveLocalPath,
    parse,
    parseExtinf,
    fetchAndParse,
    parseStreaming,
    fetchAndParseStreaming,
    countEntries,
    countEntriesFromText,
    validateM3u
};

