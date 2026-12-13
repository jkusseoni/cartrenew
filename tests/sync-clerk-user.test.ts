import assert from "node:assert/strict"
import test from "node:test"

import { placeholderEmailFor, syncClerkUser, type UserDelegate } from "../lib/users/sync-clerk-user"

type Row = { id: string; email: string; firstName: string | null; lastName: string | null }

function fakeDb(rows: Row[], opts: { failFirstUpsertWithEmailConflict?: boolean } = {}) {
  let failNext = opts.failFirstUpsertWithEmailConflict ?? false
  const db: UserDelegate = {
    async findUnique({ where }) {
      const r = rows.find((x) => x.email === where.email)
      return r ? { id: r.id, email: r.email } : null
    },
    async upsert({ where, create, update }) {
      if (failNext) {
        failNext = false
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002", meta: { target: ["email"] } })
      }
      const existing = rows.find((x) => x.id === where.id)
      const nextEmail = existing ? update.email ?? existing.email : create.email
      if (rows.some((x) => x.email === nextEmail && x.id !== where.id)) {
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002", meta: { target: ["email"] } })
      }
      if (existing) {
        Object.assign(existing, { ...update, email: nextEmail })
        return existing
      }
      rows.push({ ...create })
      return create
    },
  }
  return { db, rows }
}

const input = { id: "user_new", email: "a@example.com", firstName: "A", lastName: null }

test("creates the user with the real email when it is free", async () => {
  const { db, rows } = fakeDb([])
  await syncClerkUser(db, input)
  assert.equal(rows.find((r) => r.id === "user_new")?.email, "a@example.com")
})

test("does not crash when the email belongs to another user id", async () => {
  const { db, rows } = fakeDb([{ id: "user_old", email: "a@example.com", firstName: null, lastName: null }])
  await syncClerkUser(db, input)
  assert.equal(rows.find((r) => r.id === "user_new")?.email, placeholderEmailFor("user_new"))
  assert.equal(rows.find((r) => r.id === "user_old")?.email, "a@example.com") // old row untouched
})

test("existing row keeps its email when the new email is taken by another id", async () => {
  const { db, rows } = fakeDb([
    { id: "user_old", email: "a@example.com", firstName: null, lastName: null },
    { id: "user_new", email: "b@example.com", firstName: null, lastName: null },
  ])
  await syncClerkUser(db, input)
  const me = rows.find((r) => r.id === "user_new")
  assert.equal(me?.email, "b@example.com")
  assert.equal(me?.firstName, "A")
})

test("same user re-syncing its own email works", async () => {
  const { db, rows } = fakeDb([{ id: "user_new", email: "a@example.com", firstName: null, lastName: null }])
  await syncClerkUser(db, input)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].firstName, "A")
})

test("falls back to placeholder when the email is claimed during the write", async () => {
  const { db, rows } = fakeDb([], { failFirstUpsertWithEmailConflict: true })
  await syncClerkUser(db, input)
  assert.equal(rows.find((r) => r.id === "user_new")?.email, placeholderEmailFor("user_new"))
})

test("other errors still throw", async () => {
  const db: UserDelegate = {
    async findUnique() { return null },
    async upsert() { throw new Error("db down") },
  }
  await assert.rejects(() => syncClerkUser(db, input), /db down/)
})
