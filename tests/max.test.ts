import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_MAX_GB, StoreFull, fsRecordStore } from '../src/node/server.ts';

const rec = (slot: string, blob: string) => ({ room: 'd'.repeat(64), slot, tag: 'public', at: Date.now(), blob, wh: 'e'.repeat(64) });

test('the most a server keeps: new records and chunks refused once full, what it has still updated, counted again after a restart', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pigeonfs-max-'));
  try {
    let store = await fsRecordStore(dir, { maxBytes: 1000 });
    await store.putBlob!('a'.repeat(64), new Uint8Array(600));
    await store.put(rec('1'.repeat(64), 'x'));
    // Over the limit: a new chunk, and a new record, are refused.
    await assert.rejects(store.putBlob!('b'.repeat(64), new Uint8Array(600)), StoreFull);
    await assert.rejects(store.put(rec('2'.repeat(64), 'y'.repeat(300))), StoreFull);
    // A record it has is still updated.
    await store.put(rec('1'.repeat(64), 'newer'));
    assert.equal((await store.get('d'.repeat(64), '1'.repeat(64)))?.blob, 'newer');
    const before = store.usage().bytes;
    assert.ok(before > 600 && before <= 1000, `${before}`);
    // A restarted server counts what is on disk.
    store = await fsRecordStore(dir, { maxBytes: 1000 });
    await store.counted;
    assert.equal(store.usage().bytes, before);
    // Clearing a record frees its room.
    await store.remove!('d'.repeat(64), ['1'.repeat(64)], Date.now(), { erase: true });
    assert.equal(store.usage().bytes, 600);
    // No limit (0): takes it.
    store = await fsRecordStore(dir, { maxBytes: 0 });
    await store.putBlob!('b'.repeat(64), new Uint8Array(600));
    assert.equal(store.usage().max, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the default limit', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pigeonfs-max-'));
  try {
    assert.equal((await fsRecordStore(dir)).usage().max, DEFAULT_MAX_GB * 2 ** 30);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
