import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { listsIn } from '../src/node/server.ts';

// PeerPigeon's storage spec §20.11: the first list a server saw of a key, kept for good and through restarts.
test('§20.11 whose list is whose: kept through a restart, and never changed', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pigeonfs-lists-'));
  try {
    const one = listsIn(dir);
    assert.equal(one.get('ann'), undefined);
    one.set('ann', 'a'.repeat(64)); one.set('bob', 'b'.repeat(64));
    one.set('ann', 'c'.repeat(64));
    assert.equal(one.get('ann'), 'a'.repeat(64));
    const again = listsIn(dir);
    assert.equal(again.get('ann'), 'a'.repeat(64));
    assert.equal(again.get('bob'), 'b'.repeat(64));
    again.set('ann', 'c'.repeat(64));
    assert.equal(listsIn(dir).get('ann'), 'a'.repeat(64));
    assert.deepEqual(await readdir(dir), ['lists.json']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a lists.json that can not be read is set aside, not written over', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pigeonfs-lists-'));
  try {
    await writeFile(path.join(dir, 'lists.json'), '{"ann": "aa');
    const lists = listsIn(dir);
    assert.equal(lists.get('ann'), undefined);
    lists.set('ann', 'a'.repeat(64));
    const files = (await readdir(dir)).sort();
    assert.equal(files.length, 2);
    assert.equal(await readFile(path.join(dir, files.find((f) => f.includes('unreadable'))!), 'utf8'), '{"ann": "aa');
    assert.equal(listsIn(dir).get('ann'), 'a'.repeat(64));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
