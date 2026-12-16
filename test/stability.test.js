/**
 * Database connections, and what happens when there are none to be had: nested scopes that share
 * one, one handed back in the middle of a request, a duplicate that must not abort the
 * transaction, and the answer a webhook gives to a failure of ours.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { useSchema } from './helper.js'
const db_ = await useSchema('stability')
const db = await import('../src/server/db.ts')
const auth = await import('../src/server/auth.ts')
const convs = await import('../src/server/conversations.ts')
const { isTransient, failed } = await import('../src/server/webhook.ts')

const owner = await auth.provisionUser('stability@example.com')
const ws = owner.workspaceId
test.after(() => db_.drop())

const pid = () => db.one(`SELECT pg_backend_pid() AS pid`).then((r) => r.pid)

test('a nested same-workspace scope runs on the outer connection', async () => {
  await db.withWorkspace({ workspaceId: ws }, async () => {
    const outer = await pid()
    const inner = await db.withWorkspace({ workspaceId: ws }, pid)
    assert.equal(inner, outer)
  })
})

test('more nested scopes than the pool has connections do not deadlock', async () => {
  const many = Array.from({ length: 25 }, () =>
    db.withWorkspace({ workspaceId: ws }, () => db.withWorkspace({ workspaceId: ws }, () => db.withWorkspace({ workspaceId: ws }, pid))),
  )
  assert.equal((await Promise.all(many)).length, 25)
})

test('a scope for another workspace gets a connection of its own', async () => {
  await db.withWorkspace({ workspaceId: ws }, async () => {
    const outer = await pid()
    const other = await db.withWorkspace({ workspaceId: ws + 999 }, pid)
    assert.notEqual(other, outer)
  })
})

test('outside() commits what was written and hands the connection back', async () => {
  const ref = `out-${Date.now()}`
  await assert.rejects(
    db.withWorkspace({ workspaceId: ws }, async () => {
      await db.run(`INSERT INTO customers (workspace_id, name) VALUES (?, ?)`, ws, ref)
      await db.outside(async () => {
        // A different connection sees it: it is committed.
        const seen = await db.asSystem(() => db.one(`SELECT 1 AS one FROM customers WHERE name = ?`, ref))
        assert.equal(seen?.one, 1)
      })
      // The scope still works afterwards, on a fresh transaction.
      assert.equal((await db.one(`SELECT 1 AS one`)).one, 1)
      throw new Error('late failure')
    }),
    /late failure/,
  )
  const kept = await db.asSystem(() => db.one(`SELECT 1 AS one FROM customers WHERE name = ?`, ref))
  assert.equal(kept?.one, 1)
})

test('a savepoint keeps an error inside it from costing what was written before', async () => {
  await db.withWorkspace({ workspaceId: ws }, async () => {
    await db.run(`INSERT INTO customers (workspace_id, name) VALUES (?, 'Kept')`, ws)
    await assert.rejects(db.savepoint(() => db.run(`SELECT nothing_like_this`)))
  })
  assert.ok(await db.one(`SELECT 1 FROM customers WHERE name = 'Kept'`))
})

test('afterCommit() starts its work once the row it is about can be seen, and not if it never can', async () => {
  const seen = []
  const look = (name) => () => db.one(`SELECT name FROM customers WHERE name = ?`, name).then((r) => seen.push(r?.name ?? 'missing'))
  const add = (name) => db.run(`INSERT INTO customers (workspace_id, name) VALUES (?, ?)`, ws, name)

  await db.withWorkspace({ workspaceId: ws }, async () => {
    await add('Later')
    db.afterCommit(look('Later'))
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(seen, [], 'not while the request is still going')
  })
  await assert.rejects(
    db.withWorkspace({ workspaceId: ws }, async () => {
      await add('Never')
      db.afterCommit(look('Never'))
      throw new Error('failed')
    }),
  )
  await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(seen, ['Later'])
})

test('a task started from a scope with detached() outlives it', async () => {
  let done
  const finished = new Promise((r) => (done = r))
  await db.withWorkspace({ workspaceId: ws }, async () => {
    void db.detached(async () => {
      await new Promise((r) => setTimeout(r, 50))
      done(await db.withWorkspace({ workspaceId: ws }, pid))
    })
  })
  assert.ok(await finished)
})

test('two messages opening the same new thread together both get it', async () => {
  const c = await db.withWorkspace({ workspaceId: ws }, () =>
    db.one(`INSERT INTO customers (workspace_id, name) VALUES (?, 'Racer') RETURNING id`, ws),
  )
  const open = () => db.withWorkspace({ workspaceId: ws }, () => convs.open(ws, c.id, 'telegram', 'race:thread'))
  const [a, b] = await Promise.all([open(), open()])
  assert.equal(a.id, b.id)
})

test('a redelivered message is refused without aborting the transaction', async () => {
  await db.withWorkspace({ workspaceId: ws }, async () => {
    const c = await db.one(`INSERT INTO customers (workspace_id, name) VALUES (?, 'Redeliver') RETURNING id`, ws)
    const conv = await convs.open(ws, c.id, 'telegram', 'redeliver:thread')
    const msg = { direction: 'in', body: 'hello', externalId: `dup-${Date.now()}` }
    assert.ok(await convs.record(ws, conv.id, msg))
    assert.equal(await convs.record(ws, conv.id, msg), null)
    // Still usable.
    assert.equal((await db.one(`SELECT 1 AS one`)).one, 1)
  })
})

test('transient failures answer 503 and others keep 200', async () => {
  assert.equal(isTransient(Object.assign(new Error('x'), { code: '57P01' })), true)
  assert.equal(isTransient(Object.assign(new Error('x'), { code: '40P01' })), true)
  assert.equal(isTransient(new Error('timeout exceeded when trying to connect')), true)
  assert.equal(isTransient(Object.assign(new Error('x'), { code: '23505' })), false)
  assert.equal(isTransient(new Error('boom')), false)
  const quiet = console.error
  console.error = () => {}
  try {
    const down = failed('t', new Error('timeout exceeded when trying to connect'))
    assert.equal(down.status, 503)
    assert.equal(down.headers.get('retry-after'), '30')
    assert.equal(failed('t', new Error('boom')).status, 200)
  } finally {
    console.error = quiet
  }
})
