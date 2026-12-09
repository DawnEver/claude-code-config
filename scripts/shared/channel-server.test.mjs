import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CHANNEL_SERVER, channelServerState, ensureChannelServer } from './channel-server.mjs';
import { tempDir } from './temp-dir.mjs';

function fixture(config) {
  const dir = tempDir('channel-server-');
  const server = path.join(dir, 'server.mjs');
  fs.writeFileSync(server, '');
  const file = path.join(dir, '.claude.json');
  if (config !== undefined) fs.writeFileSync(file, JSON.stringify(config));
  return { file, server, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('a config without the server is missing, and ensure registers it keeping other keys', () => {
  const f = fixture({ numStartups: 4, mcpServers: { other: { command: 'x' } } });
  assert.equal(channelServerState(f.file, f.server), 'missing');
  assert.equal(ensureChannelServer(f.file, f.server), true);
  const c = f.read();
  assert.equal(c.numStartups, 4);
  assert.deepEqual(c.mcpServers.other, { command: 'x' });
  assert.deepEqual(c.mcpServers[CHANNEL_SERVER], { type: 'stdio', command: 'node', args: [f.server], env: {} });
  assert.equal(channelServerState(f.file, f.server), 'ok');
  assert.equal(ensureChannelServer(f.file, f.server), false);
});

test('a registration pointing at another path is stale and is rewritten', () => {
  const other = path.join(tempDir('channel-server-'), 'server.mjs');
  fs.writeFileSync(other, '');
  const f = fixture({ mcpServers: { [CHANNEL_SERVER]: { command: 'node', args: [other] } } });
  assert.equal(channelServerState(f.file, f.server), 'stale');
  assert.equal(ensureChannelServer(f.file, f.server), true);
  assert.deepEqual(f.read().mcpServers[CHANNEL_SERVER].args, [f.server]);
});

test('an absent or unreadable config is never created or repaired', () => {
  const absent = fixture();
  assert.equal(channelServerState(absent.file, absent.server), 'no-config');
  assert.equal(ensureChannelServer(absent.file, absent.server), false);
  assert.equal(fs.existsSync(absent.file), false);
  const broken = fixture();
  fs.writeFileSync(broken.file, '{not json');
  assert.equal(ensureChannelServer(broken.file, broken.server), false);
  assert.equal(fs.readFileSync(broken.file, 'utf8'), '{not json');
});

test('a registration whose server file does not exist is dangling; a missing server is never registered', () => {
  const f = fixture({ mcpServers: { [CHANNEL_SERVER]: { command: 'node', args: ['/gone/server.mjs'] } } });
  fs.unlinkSync(f.server);
  assert.equal(channelServerState(f.file, f.server), 'dangling');
  assert.equal(ensureChannelServer(f.file, f.server), false, 'registering a file that is not there would start no channel');
  assert.deepEqual(f.read().mcpServers[CHANNEL_SERVER].args, ['/gone/server.mjs']);
  fs.writeFileSync(f.server, '');
  assert.equal(ensureChannelServer(f.file, f.server), true, 'PLANTED CONTROL: once the file exists it is registered');
  assert.equal(channelServerState(f.file, f.server), 'ok');
});
