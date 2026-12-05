import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fsRecordStore } from '../src/node/server.ts';

// A room's pages store's pages expire unless renewed (PeerPigeon's pages storage); other blobs are kept for good.
test('expiring pages on disk: kept until their time, dropped after, remembered across a restart', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pigeonfs-leases-'));
  try {
    const page = 'a'.repeat(64), file = 'b'.repeat(64), both = 'c'.repeat(64);
    let store = await fsRecordStore(dir);
    for (const a of [page, file, both]) await store.putBlob!(a, new Uint8Array([1, 2, 3]));
    await store.leaseBlob!(page, 1000);
    await store.leaseBlob!(both, 1000);
    await store.keepBlob!(both); // the same bytes put again for a file: kept for good
    assert.equal(await store.blobLease!(page), 1000);
    assert.equal(await store.blobLease!(file), null);
    assert.equal(await store.blobLease!(both), null);
    // Renewed: its time starts again.
    await store.leaseBlob!(page, 5000);
    assert.deepEqual(await store.dropExpiredBlobs!(4000), []);
    // Written to leases.json a moment after a change: a restarted server still knows.
    await new Promise((r) => setTimeout(r, 2500));
    store = await fsRecordStore(dir);
    assert.equal(await store.blobLease!(page), 5000);
    assert.deepEqual(await store.dropExpiredBlobs!(6000), [page]);
    assert.equal(await store.getBlob!(page), null);
    assert.ok(await store.getBlob!(file));
    assert.ok(await store.getBlob!(both));
    assert.deepEqual((await store.blobs!()).sort(), [file, both]);
    assert.ok(!(await readdir(path.join(dir, 'blobs', 'aa')).catch(() => [] as string[])).includes(page), 'the file is gone');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
