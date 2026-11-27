import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  JSON_FILE_INDENT,
  TEMP_FILE_SUFFIX,
  uniqueTempPath,
  writeJsonFileAtomic,
  writeTextFileAtomic,
} from './atomic-file-write'

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'pi-atomic-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('a file is replaced whole, and no temp file is left behind', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'store.json')
    await writeTextFileAtomic(path, 'first')
    await writeTextFileAtomic(path, 'second')
    assert.equal(await readFile(path, 'utf8'), 'second')
    // A leftover temp file would accumulate one per write.
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.endsWith(TEMP_FILE_SUFFIX)),
      [],
    )
  })
})

test('the containing directory is created, so a first run needs no setup', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'nested', 'deeper', 'store.json')
    await writeJsonFileAtomic(path, { tags: ['a'] })
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { tags: ['a'] })
  })
})

test('json is indented the way the stores have always written it', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'store.json')
    await writeJsonFileAtomic(path, { a: 1 })
    assert.equal(await readFile(path, 'utf8'), JSON.stringify({ a: 1 }, null, JSON_FILE_INDENT))
  })
})

test('a failed write cleans up its temp file', async () => {
  await withTempDir(async (dir) => {
    // A directory standing where the file must go makes the final rename fail.
    const path = join(dir, 'store.json')
    await mkdir(path)
    await assert.rejects(writeTextFileAtomic(path, 'payload'))
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.endsWith(TEMP_FILE_SUFFIX)),
      [],
    )
  })
})

test('two concurrent writes never share a temp path', () => {
  const path = '/tmp/store.json'
  assert.notEqual(uniqueTempPath(path), uniqueTempPath(path))
})
