import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { test } from 'node:test';
import { createChannelServer } from './channel.mjs';
import { tempDir } from '../../scripts/shared/temp-dir.mjs';
import { handOver, messageOf, readSpoolDir } from './mailpost.mjs';

const ROW = { to: 'G', body: 'one\ntwo', sender: 'WSa', harness: 'claude', reply_to: '', session: '' };
const spool = () => tempDir('mailpost-');
/** The hearer's half as dev_lab.dev.mailpost keeps it: take by rename, answer whole. */
const hearer = (t, dir, answer) => {
  const seen = [];
  fs.writeFileSync(path.join(dir, 'live'), '');
  const timer = setInterval(() => {
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.out'))) {
      const base = path.join(dir, name.slice(0, -4));
      fs.renameSync(`${base}.out`, `${base}.taken`);
      seen.push(JSON.parse(fs.readFileSync(`${base}.taken`, 'utf8')));
      if (answer) { fs.writeFileSync(`${base}.tmp`, JSON.stringify(answer)); fs.renameSync(`${base}.tmp`, `${base}.ans`); }
      fs.unlinkSync(`${base}.taken`);
    }
  }, 5);
  t.after(() => clearInterval(timer));
  return seen;
};

test('the hearer posts the whole message once, and nothing is left behind', async (t) => {
  const dir = spool();
  const seen = hearer(t, dir, { id: '77' });
  assert.equal(await handOver(dir, ROW), '77');
  assert.deepEqual(seen, [ROW]);
  assert.deepEqual(fs.readdirSync(dir), ['live']);
});

test('without a live hearer nothing is written and the CLI is named', async (t) => {
  const dir = spool();
  await assert.rejects(handOver(dir, ROW), /no live hearer.*dev_lab\.dev\.mail send/);
  const old = new Date(Date.now() - 60000);
  fs.writeFileSync(path.join(dir, 'live'), '');
  fs.utimesSync(path.join(dir, 'live'), old, old);
  await assert.rejects(handOver(dir, ROW), /no live hearer/);
  assert.deepEqual(fs.readdirSync(dir), ['live']);
});

test('a message nobody takes is taken back; one taken and unanswered is uncertain', async (t) => {
  const dir = spool();
  fs.writeFileSync(path.join(dir, 'live'), '');
  await assert.rejects(handOver(dir, ROW, { takeMs: 20 }), (e) => /did not take/.test(e.message) && !e.uncertain);
  assert.deepEqual(fs.readdirSync(dir), ['live'], 'a hearer waking late posts nothing');
  hearer(t, dir, null);
  await assert.rejects(handOver(dir, ROW, { takeMs: 20, answerMs: 80 }), (e) => e.uncertain === true);
});

test('a refusal and an unreachable server are said apart', async (t) => {
  const dir = spool();
  hearer(t, dir, { refused: '401' });
  await assert.rejects(handOver(dir, ROW), /refused it: 401/);
});

test('mail_send names its sender and checks its words', () => {
  assert.deepEqual(messageOf({ to: ' G ', body: 'x', from: 'WSa', reply_to: 'c850' }), { ...ROW, body: 'x', reply_to: 'c850' });
  assert.equal(messageOf({ to: 'G', body: 'x', from: 'WSa' }, 's-1').session, 's-1');
  for (const bad of [{}, { to: 'G', body: 'x' }, { to: 'G', body: '', from: 'a' }, { to: 'G', body: 'x', from: 'a', reply_to: 'the last' }]) {
    assert.throws(() => messageOf(bad));
  }
});

test('the tool answers the id through the channel, and says why when it cannot', async (t) => {
  const dir = spool();
  hearer(t, dir, { id: '9' });
  const out = [];
  let where = { dir, why: null };
  const server = createChannelServer({ write: (m) => out.push(m), link: {}, mail: () => where });
  const call = () => server.onMessage({ id: 1, method: 'tools/call', params: { name: 'mail_send', arguments: { to: 'G', body: 'x', from: 'WSa' } } });
  await call();
  assert.equal(out.at(-1).result.content[0].text, 'sent c9 to G');
  where = { dir: null, why: 'mailpost door failed' };
  await call();
  assert.equal(out.at(-1).result.isError, true);
  assert.match(out.at(-1).result.content[0].text, /mailpost door failed/);
});

test('the spool is read through the dev-lab door', () => {
  const abs = path.resolve('/x/mailpost');
  assert.deepEqual(readSpoolDir({ python: 'py', run: () => ({ status: 0, stdout: `${abs}\n` }) }), { dir: abs, why: null });
  assert.equal(readSpoolDir({ python: 'py', run: () => ({ status: 1, stderr: 'No module named dev_lab.dev.mailpost' }) }).dir, null);
});
