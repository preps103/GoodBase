"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { getEntitlements, validPrice, signLicense } = require("../src/services/goodlabs-billing.service");

const plans = { lifetime: { priceId: "price_lifetime" }, storage: { priceId: "price_storage" } };
const lifetimePayment = {
  status: "succeeded",
  metadata: { goodlabs_plan: "lifetime", goodlabs_price: "price_lifetime" },
  latest_charge: { paid: true, disputed: false, amount_refunded: 0 },
};

function stripeFor(payments, subscriptions) {
  return {
    paymentIntents: { list({ customer }) { assert.equal(customer, "cus_owner"); return payments; } },
    subscriptions: { list({ customer, status }) {
      assert.equal(customer, "cus_owner");
      assert.equal(status, "active");
      return subscriptions.filter(subscription => subscription.status === status);
    } },
  };
}

test("GoodLabs recognizes settled lifetime payments and separately purchased active storage", async () => {
  const storage = { status: "active", metadata: { goodlabs_plan: "storage" }, items: { data: [{ price: { id: "price_storage" } }] } };
  assert.deepEqual(await getEntitlements(stripeFor([lifetimePayment], [storage]), "cus_owner", plans), { lifetime: true, storage: true });
  assert.deepEqual(await getEntitlements(stripeFor([], [storage]), "cus_owner", plans), { lifetime: false, storage: true });
});

test("GoodLabs excludes refunded, disputed, unpaid, and unrelated charges and inactive subscriptions", async () => {
  const charges = [
    { ...lifetimePayment, latest_charge: { ...lifetimePayment.latest_charge, amount_refunded: 1 } },
    { ...lifetimePayment, latest_charge: { ...lifetimePayment.latest_charge, disputed: true } },
    { ...lifetimePayment, status: "processing" },
    { ...lifetimePayment, metadata: { goodlabs_plan: "other", goodlabs_price: "price_lifetime" } },
  ];
  const storage = { status: "past_due", metadata: { goodlabs_plan: "storage" }, items: { data: [{ price: { id: "price_storage" } }] } };
  assert.deepEqual(await getEntitlements(stripeFor(charges, [storage]), "cus_owner", plans), { lifetime: false, storage: false });
});

test("GoodLabs price validation separates lifetime purchases from monthly storage", () => {
  const lifetime = { currency: "usd", unit_amount: 1999, type: "one_time" };
  const storage = { ...lifetime, type: "recurring", recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } };
  assert.equal(validPrice("lifetime", lifetime), true);
  assert.equal(validPrice("lifetime", storage), false);
  assert.equal(validPrice("storage", storage), true);
  assert.equal(validPrice("storage", { ...storage, recurring: { ...storage.recurring, interval_count: 12 } }), false);
});

test("GoodLabs license downloads have a verifiable signature over their claims", () => {
  const { generateKeyPairSync, verify } = require("node:crypto");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const license = signLicense("owner-id", privateKey);
  const claims = JSON.parse(Buffer.from(license.payload, "base64url").toString());
  assert.equal(claims.owner, "owner-id");
  assert.equal(claims.plan, "lifetime");
  assert.equal(verify(null, Buffer.from(license.payload), publicKey, Buffer.from(license.signature, "base64url")), true);
  assert.equal(verify(null, Buffer.from(license.payload + "a"), publicKey, Buffer.from(license.signature, "base64url")), false);
});
