#!/usr/bin/env node
import path from 'path';
import os from 'os';
import fs from 'fs';
import { PassThrough } from 'stream';
import { armDeadline } from '../shared/hook-deadline.mjs';

// A status line abandoned by the harness ends itself (hook-deadline.mjs) instead of waiting on its stdin forever.
armDeadline('hud-hook');

function getLatestPluginPath() {
    const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    const baseDir = path.join(configDir, 'plugins', 'cache');

    if (!fs.existsSync(baseDir)) {
        console.error(`Error: Directory not found ${baseDir}`);
        process.exit(1);
    }

    let latestPath = '';
    let maxVersionValue = -1;

    try {
        const vendors = fs.readdirSync(baseDir);
        for (const vendor of vendors) {
            const hudPath = path.join(baseDir, vendor, 'claude-hud');
            if (fs.existsSync(hudPath)) {
                const versions = fs.readdirSync(hudPath);
                for (const v of versions) {
                    const vParts = v.split('.').map(Number);
                    if (vParts.length >= 3) {
                        const vValue = vParts[0] * 10000 + vParts[1] * 100 + vParts[2];
                        if (vValue > maxVersionValue) {
                            const indexPath = path.join(hudPath, v, 'dist', 'index.js');
                            if (fs.existsSync(indexPath)) {
                                maxVersionValue = vValue;
                                latestPath = indexPath;
                            }
                        }
                    }
                }
            }
        }
    } catch (err) {
        console.error('Error searching plugin directory:', err);
        process.exit(1);
    }

    return latestPath;
}

const cols = process.stdout.columns || process.stderr.columns || 120;
process.env.COLUMNS = String(Math.max(cols > 4 ? cols - 4 : cols, 40));

const pluginEntry = getLatestPluginPath();

if (!pluginEntry) {
    console.error('claude-hud index.js entry file not found');
    process.exit(1);
}

// Tee the statusLine payload: its rate_limits feed the dashboard's quota, recorded in place by the quota tool
// (scripts/usage/quota, `record claude --dir <config dir>`): a few small file writes, no child to wait for.
// claude-hud then reads the same bytes from a replayed stdin.
// Never let the tee break the status line: any failure here leaves claude-hud to decide.
if (!process.stdin.isTTY) {
    try {
        const chunks = [];
        for await (const c of process.stdin) chunks.push(c);
        const raw = Buffer.concat(chunks).toString('utf8');
        try {
            const [{ recordsQuota }, { configDir }, { recordPayload }, { defaultStore }] = await Promise.all([
                import('../shared/config.mjs'), import('../shared/seats.mjs'), import('../usage/quota/cli.mjs'),
                import('../usage/quota/store.mjs')]);
            // Off unless this host runs the dashboard: nothing else reads the series.
            if (recordsQuota()) recordPayload('claude', JSON.parse(raw), defaultStore(), { now: Date.now(), dir: configDir() });
        } catch { /* not a payload, or no quota tool */ }
        const replay = new PassThrough();
        replay.end(raw);
        Object.defineProperty(process, 'stdin', { value: replay, configurable: true });
    } catch { /* status line still renders */ }
}

const pluginModule = await import(`file://${pluginEntry.replace(/\\/g, '/')}`);
if (pluginModule.main) await pluginModule.main();
