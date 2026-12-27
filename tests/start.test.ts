// A server with many chunks starts serving before it has counted them (Dan, Dec 26: PigeonFS on the Mini took
// 8 minutes to come up after a restart, listing and sizing 377,000 chunk files on a USB drive first).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { StoreFull, fsRecordStore } from '../src/node/server.ts';

const addr = (i: number) => createHash('sha256').update(String(i)).digest('hex');

test('opens before the chunks are counted; chunks read meanwhile; the limit and the count wait for the count', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pigeonfs-start-'));
  try {
    const n = 3000;
    for (let i = 0; i < n; i++) {
      const a = addr(i);
      await mkdir(path.join(dir, 'blobs', a.slice(0, 2)), { recursive: true });
      await writeFile(path.join(dir, 'blobs', a.slice(0, 2), a), new Uint8Array(10));
    }
    let done = false;
    const store = await fsRecordStore(dir, { maxBytes: 0 });
    void store.counted.then(() => { done = true; });
    assert.equal(done, false, 'the store opened before counting finished');
    assert.equal((await store.getBlob!(addr(n - 1)))?.length, 10, 'a chunk is served before it is counted');
    await store.counted;
    assert.equal((await store.blobUsage!()).count, n);
    assert.equal(store.usage().bytes, n * 10);
    // With a limit, a new chunk waits for the count: 3000 x 10 bytes already there, so 30,005 doesn't fit.
    const limited = await fsRecordStore(dir, { maxBytes: n * 10 + 5 });
    await assert.rejects(limited.putBlob!('f'.repeat(64), new Uint8Array(10)), StoreFull);
    await limited.putBlob!('e'.repeat(64), new Uint8Array(5));
    assert.equal(limited.usage().bytes, n * 10 + 5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const rec = (room: string, slot: string, blob: string) => ({ room, slot, tag: 't', blob, at: Date.now() }) as never;

test('records: the second start serves from records-index.json at once, then takes what only the files have', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pigeonfs-index-'));
  const room = 'a'.repeat(64);
  try {
    let store = await fsRecordStore(dir, { maxBytes: 0 });
    await store.put(rec(room, '1'.repeat(64), 'one'));
    await store.put(rec(room, '2'.repeat(64), 'two'));
    assert.ok(!existsSync(path.join(dir, 'records-index.json')), 'not written while running')
    store.flush(); // as on a stop
    // Changed behind the index file's back (as in the moment before a stop): a new file, one changed, one gone.
    await writeFile(path.join(dir, 'rooms', room, `${'3'.repeat(64)}.json`), JSON.stringify(rec(room, '3'.repeat(64), 'three')));
    await writeFile(path.join(dir, 'rooms', room, `${'2'.repeat(64)}.json`), JSON.stringify(rec(room, '2'.repeat(64), 'two, newer')));
    await rm(path.join(dir, 'rooms', room, `${'1'.repeat(64)}.json`));
    assert.ok(existsSync(path.join(dir, 'records-index.json')), 'written on a stop')
    store = await fsRecordStore(dir, { maxBytes: 0 });
    assert.ok(!existsSync(path.join(dir, 'records-index.json')), 'used up by the start: none while running')
    // At once: what the index file says.
    assert.equal((await store.get(room, '1'.repeat(64)))?.blob, 'one');
    // Put now: newer than the file read in the background.
    await store.put(rec(room, '4'.repeat(64), 'four'));
    await store.recordsChecked;
    assert.equal(await store.get(room, '1'.repeat(64)), null);
    assert.equal((await store.get(room, '2'.repeat(64)))?.blob, 'two, newer');
    assert.equal((await store.get(room, '3'.repeat(64)))?.blob, 'three');
    assert.equal((await store.get(room, '4'.repeat(64)))?.blob, 'four');
    assert.equal((await store.list(room)).length, 3);
    // A third start after a crash (no clean index file): the record files are read before it opens.
    await writeFile(path.join(dir, 'rooms', room, `${'5'.repeat(64)}.json`), JSON.stringify(rec(room, '5'.repeat(64), 'five')));
    store = await fsRecordStore(dir, { maxBytes: 0 });
    assert.equal((await store.list(room)).length, 4);
    // After a clean stop, the next start has it all at once.
    store.flush();
    store = await fsRecordStore(dir, { maxBytes: 0 });
    assert.equal((await store.list(room)).length, 4);
    // Let the index writes still pending from the earlier stores finish before the folder is removed.
    await store.recordsChecked;
    await new Promise((r) => setTimeout(r, 2500));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
