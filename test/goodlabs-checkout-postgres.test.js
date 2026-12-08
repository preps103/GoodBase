"use strict";

const assert = require("node:assert/strict");
const { generateKeyPairSync, randomUUID, verify } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

test("checkout reuses open sessions and issues an owner-bound license only after settlement", {
  skip: !process.env.GOODLABS_TEST_DATABASE_URL && "Requires an isolated PostgreSQL test database",
}, async t => {
  process.env.DATABASE_URL = process.env.GOODLABS_TEST_DATABASE_URL;
  process.env.GOODLABS_LIFETIME_PRICE_ID = "price_lifetime";
  process.env.GOODLABS_LIFETIME_FULFILLMENT_READY = "1";
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  process.env.GOODLABS_LICENSE_PRIVATE_KEY_BASE64 = Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64");
  const { pool, query } = require("../src/config/database");
  t.after(() => pool.end());
  const { checkout, lifetimeLicense, summary } = require("../src/services/goodlabs-billing.service");
  await query("CREATE TABLE IF NOT EXISTS users (id UUID PRIMARY KEY)");
  await query(fs.readFileSync(path.join(__dirname, "../migrations/20261208_goodlabs_billing.sql"), "utf8"));
  const owner = randomUUID();
  const otherOwner = randomUUID();
  await query("INSERT INTO users (id) VALUES ($1), ($2)", [owner, otherOwner]);
  try {
    const sessions = [];
    const payments = [];
    let createdCustomers = 0;
    const stripe = {
      prices: { retrieve: async () => ({ active: true, type: "one_time", currency: "usd", unit_amount: 1999 }) },
      customers: { create: async () => ({ id: `cus_fixture_${++createdCustomers}` }) },
      paymentIntents: { list: ({ customer }) => payments.filter(payment => payment.customer === customer) },
      checkout: {
        sessions: {
          list: ({ customer, status }) => sessions.filter(session => session.customer === customer && session.status === status),
          create: async request => {
            assert.equal(request.mode, "payment");
            assert.deepEqual(request.line_items, [{ price: "price_lifetime", quantity: 1 }]);
            const session = { ...request, status: "open", url: "https://checkout.stripe.com/fixture" };
            sessions.push(session);
            return session;
          },
        },
      },
    };

    const results = await Promise.all([checkout(owner, "lifetime", stripe), checkout(owner, "lifetime", stripe)]);
    assert.deepEqual(results, [{ url: sessions[0].url }, { url: sessions[0].url }]);
    assert.equal(createdCustomers, 1);
    assert.equal(sessions.length, 1);
    await assert.rejects(lifetimeLicense(owner, stripe), { code: "GOODLABS_LICENSE_REQUIRED" });

    const session = sessions[0];
    const payment = {
      customer: session.customer,
      status: "succeeded",
      metadata: session.payment_intent_data.metadata,
      latest_charge: { paid: true, disputed: false, amount_refunded: 0 },
    };
    payments.push(payment);
    assert.equal((await summary(owner, stripe)).entitlements.lifetime, true);
    assert.equal((await summary(otherOwner, stripe)).entitlements.lifetime, false);
    const license = await lifetimeLicense(owner, stripe);
    assert.equal(JSON.parse(Buffer.from(license.payload, "base64url")).owner, owner);
    assert.equal(verify(null, Buffer.from(license.payload), publicKey, Buffer.from(license.signature, "base64url")), true);
    await assert.rejects(checkout(owner, "lifetime", stripe), { code: "GOODLABS_PLAN_ACTIVE" });
    payment.latest_charge.amount_refunded = 1999;
    await assert.rejects(lifetimeLicense(owner, stripe), { code: "GOODLABS_LICENSE_REQUIRED" });
  } finally {
    await query("DELETE FROM users WHERE id IN ($1, $2)", [owner, otherOwner]);
  }
});
