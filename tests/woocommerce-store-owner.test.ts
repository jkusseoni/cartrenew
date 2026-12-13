import assert from "node:assert/strict"
import test from "node:test"

import {
  apiKeysMatch,
  decideStoreClaim,
  isUnclaimedWooOwner,
  unclaimedWooOwnerId,
} from "../lib/woocommerce/store-owner"

test("placeholder owner ids keep the old woo_<slug> shape", () => {
  assert.equal(unclaimedWooOwnerId("https://shop.example.com"), "woo_shop_example_com")
  assert.equal(unclaimedWooOwnerId("https://"), "woo_store")
  assert.equal(isUnclaimedWooOwner("woo_shop_example_com"), true)
  assert.equal(isUnclaimedWooOwner("user_2abc"), false)
  assert.equal(isUnclaimedWooOwner(null), true)
})

test("api keys must match exactly", () => {
  assert.equal(apiKeysMatch("abc123", "abc123"), true)
  assert.equal(apiKeysMatch("abc123", "abc124"), false)
  assert.equal(apiKeysMatch("abc123", "abc12"), false)
  assert.equal(apiKeysMatch(null, "abc123"), false)
  assert.equal(apiKeysMatch("abc123", ""), false)
})

test("a wrong key never links, whoever owns the store", () => {
  for (const currentOwner of ["woo_shop", "user_a", "user_b"]) {
    assert.deepEqual(decideStoreClaim({ currentOwner, userId: "user_a", apiKeyMatches: false }), {
      ok: false,
      reason: "bad_credentials",
    })
  }
})

test("the right key links a placeholder-owned store", () => {
  assert.deepEqual(decideStoreClaim({ currentOwner: "woo_shop", userId: "user_a", apiKeyMatches: true }), {
    ok: true,
    alreadyLinked: false,
  })
})

test("linking again to the same account is a no-op", () => {
  assert.deepEqual(decideStoreClaim({ currentOwner: "user_a", userId: "user_a", apiKeyMatches: true }), {
    ok: true,
    alreadyLinked: true,
  })
})

test("a store already on another real account is not taken over", () => {
  assert.deepEqual(decideStoreClaim({ currentOwner: "user_b", userId: "user_a", apiKeyMatches: true }), {
    ok: false,
    reason: "owned_by_other_account",
  })
})
