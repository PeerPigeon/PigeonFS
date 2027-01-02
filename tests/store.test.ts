// The storage server's record store on disk: clearing sets records aside; erasing deletes them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fsRecordStore } from '../src/node/server.ts'

const hex = (c: string) => c.repeat(64)
const rec = (room: string, slot: string, at: number) => ({ room, slot, tag: 'a'.repeat(16), at, blob: { iv: 'x', ct: 'y' }, wh: 'f'.repeat(64) }) as any

test("whether blobs are here, before and after the chunks are counted", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pfs-store-"))
  const first = await fsRecordStore(dir); await first.counted
  await first.putBlob!(hex("a"), new Uint8Array(10))
  assert.deepEqual(await first.hasBlobs!([hex("a"), hex("b"), "../x"]), [true, false, false])
  const again = await fsRecordStore(dir)
  assert.deepEqual(await again.hasBlobs!([hex("a"), hex("b"), "../x"]), [true, false, false]); await again.counted
  assert.deepEqual(await again.hasBlobs!([hex("a"), hex("b")]), [true, false])
})

test('a clear sets records aside in removed/; an erase deletes them, keeping only when (no content)', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pfs-store-'))
  const store = await fsRecordStore(dir)
  const room = hex('1')
  for (const [s, at] of [['a', 1], ['b', 2], ['c', 3]] as const) await store.put(rec(room, hex(s), at))
  assert.equal(await store.remove!(room, [hex('a')], 10), 1)
  assert.ok(existsSync(path.join(dir, 'removed')), 'a clear is set aside')
  const asideBefore = (await readdir(path.join(dir, 'removed'))).length
  assert.equal(await store.remove!(room, [hex('b')], 11, { erase: true }), 1)
  assert.equal((await readdir(path.join(dir, 'removed'))).length, asideBefore, 'an erase sets nothing aside')
  assert.deepEqual((await store.list(room)).map((r) => r.slot), [hex('c')])
  assert.equal(await store.clearedAt!(room, hex('b')), 11, 'when it was erased is kept, so an old copy is not taken again')
  // A fresh start reads the same: the erased file is gone from disk.
  const again = await fsRecordStore(dir)
  assert.deepEqual((await again.list(room)).map((r) => r.slot), [hex('c')])
})
