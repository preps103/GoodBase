"use strict";

const Stripe = require("stripe");
const { createPrivateKey, sign } = require("node:crypto");
const { pool, query } = require("../config/database");

const ORIGIN = "https://labs.goodos.app";
const PLANS = Object.freeze({
  lifetime: { mode: "payment", priceKey: "GOODLABS_LIFETIME_PRICE_ID", readyKey: "GOODLABS_LIFETIME_FULFILLMENT_READY" },
  storage: { mode: "subscription", priceKey: "GOODLABS_STORAGE_PRICE_ID", readyKey: "GOODLABS_STORAGE_FULFILLMENT_READY" },
});

function error(message, statusCode, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

function stripeClient() {
  const key = process.env.GOODLABS_STRIPE_SECRET_KEY || "";
  return /^sk_(?:test|live)_/.test(key) ? new Stripe(key, { maxNetworkRetries: 1, timeout: 10_000 }) : null;
}

function validPrice(plan, price) {
  return price.currency === "usd" && Number.isSafeInteger(price.unit_amount) && price.unit_amount > 0 &&
    (plan === "lifetime"
      ? price.type === "one_time"
      : price.type === "recurring" && price.recurring?.interval === "month" && price.recurring.interval_count === 1 &&
        price.recurring.usage_type === "licensed");
}

function licenseKey() {
  const encoded = process.env.GOODLABS_LICENSE_PRIVATE_KEY_BASE64;
  if (!encoded) return null;
  const key = createPrivateKey(Buffer.from(encoded, "base64"));
  return key.asymmetricKeyType === "ed25519" ? key : null;
}

async function loadPlans(stripe) {
  if (!stripe) return {};
  const entries = await Promise.all(Object.entries(PLANS).map(async ([plan, config]) => {
    const priceId = process.env[config.priceKey] || "";
    if (!/^price_[a-zA-Z0-9]+$/.test(priceId)) return [plan, null];
    const price = await stripe.prices.retrieve(priceId);
    return [plan, validPrice(plan, price) ? {
      priceId,
      amount: price.unit_amount,
      currency: price.currency,
      available: price.active && process.env[config.readyKey] === "1" && (plan !== "lifetime" || Boolean(licenseKey())),
    } : null];
  }));
  return Object.fromEntries(entries);
}

async function findCustomer(owner, database = { query }) {
  const result = await database.query("SELECT stripe_customer_id FROM goodlabs_billing_customers WHERE owner_user_id = $1", [owner]);
  return result.rows[0]?.stripe_customer_id || null;
}

async function getEntitlements(stripe, customer, plans) {
  const entitlements = { lifetime: false, storage: false };
  if (!stripe || !customer) return entitlements;
  if (plans.lifetime) {
    for await (const payment of stripe.paymentIntents.list({ customer, limit: 100, expand: ["data.latest_charge"] })) {
      const charge = payment.latest_charge;
      if (payment.metadata?.goodlabs_plan === "lifetime" &&
          payment.metadata.goodlabs_price === plans.lifetime.priceId &&
          payment.status === "succeeded" && charge && typeof charge === "object" &&
          charge.paid && !charge.disputed && charge.amount_refunded === 0) {
        entitlements.lifetime = true;
        break;
      }
    }
  }
  if (plans.storage) {
    for await (const subscription of stripe.subscriptions.list({ customer, status: "active", limit: 100 })) {
      if (subscription.metadata?.goodlabs_plan === "storage" &&
          subscription.items.data.some(item => item.price.id === plans.storage.priceId)) {
        entitlements.storage = true;
        break;
      }
    }
  }
  return entitlements;
}

async function summary(owner, stripe = stripeClient()) {
  const plans = await loadPlans(stripe);
  const customer = stripe ? await findCustomer(owner) : null;
  const salesEnabled = Object.values(plans).some(plan => plan?.available);
  return { plans, entitlements: await getEntitlements(stripe, customer, plans), canManage: Boolean(customer), salesEnabled };
}

async function checkout(owner, plan, stripe = stripeClient()) {
  if (typeof plan !== "string" || !Object.hasOwn(PLANS, plan)) throw error("Choose a GoodLabs billing plan.", 400, "GOODLABS_PLAN_INVALID");
  const plans = await loadPlans(stripe);
  if (!plans[plan]?.available) throw error("Checkout is not available for this plan yet.", 503, "GOODLABS_CHECKOUT_UNAVAILABLE");

  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`goodlabs-billing:${owner}`]);
    let customer = await findCustomer(owner, db);
    if (!customer) {
      const created = await stripe.customers.create({ metadata: { goodlabs_owner: owner } }, { idempotencyKey: `goodlabs-customer:${owner}` });
      customer = created.id;
      await db.query("INSERT INTO goodlabs_billing_customers (owner_user_id, stripe_customer_id) VALUES ($1, $2)", [owner, customer]);
    }
    const entitlements = await getEntitlements(stripe, customer, plans);
    if (entitlements[plan]) throw error("This plan is already active.", 409, "GOODLABS_PLAN_ACTIVE");

    const { priceId } = plans[plan];
    if (plan === "storage") {
      for await (const subscription of stripe.subscriptions.list({ customer, status: "all", limit: 100 })) {
        if (subscription.metadata?.goodlabs_plan === "storage" && !["canceled", "incomplete_expired"].includes(subscription.status)) {
          throw error("Manage your existing storage subscription in the billing portal.", 409, "GOODLABS_STORAGE_SUBSCRIPTION_EXISTS");
        }
      }
    }
    for await (const session of stripe.checkout.sessions.list({ customer, status: "open", limit: 100 })) {
      if (session.metadata?.goodlabs_plan === plan && session.metadata.goodlabs_price === priceId && session.url) {
        await db.query("COMMIT");
        return { url: session.url };
      }
    }

    const metadata = { goodlabs_plan: plan, goodlabs_price: priceId };
    const mode = PLANS[plan].mode;
    const session = await stripe.checkout.sessions.create({
      customer,
      mode,
      line_items: [{ price: priceId, quantity: 1 }],
      payment_method_types: ["card"],
      success_url: `${ORIGIN}/?billing=complete`,
      cancel_url: `${ORIGIN}/?billing=cancelled`,
      metadata,
      ...(mode === "payment" ? { payment_intent_data: { metadata } } : { subscription_data: { metadata } }),
    });
    await db.query("COMMIT");
    return { url: session.url };
  } catch (failure) {
    await db.query("ROLLBACK");
    throw failure;
  } finally {
    db.release();
  }
}

async function portal(owner) {
  const stripe = stripeClient();
  const customer = stripe ? await findCustomer(owner) : null;
  if (!customer) throw error("No GoodLabs billing account was found.", 404, "GOODLABS_CUSTOMER_NOT_FOUND");
  const session = await stripe.billingPortal.sessions.create({ customer, return_url: `${ORIGIN}/?billing=manage` });
  return { url: session.url };
}

function signLicense(owner, key) {
  const claims = { format: "goodlabs.license.v1", plan: "lifetime", owner, issuedAt: new Date().toISOString() };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return { payload, signature: sign(null, Buffer.from(payload), key).toString("base64url") };
}

async function lifetimeLicense(owner, stripe = stripeClient()) {
  const key = licenseKey();
  if (!key) throw error("Lifetime license delivery is unavailable.", 503, "GOODLABS_LICENSE_UNAVAILABLE");
  if (!(await summary(owner, stripe)).entitlements.lifetime) {
    throw error("A verified lifetime purchase is required.", 403, "GOODLABS_LICENSE_REQUIRED");
  }
  return signLicense(owner, key);
}

async function hasStorageEntitlement(owner) {
  const stripe = stripeClient();
  if (!stripe) return false;
  const customer = await findCustomer(owner);
  if (!customer) return false;
  const plans = await loadPlans(stripe);
  return (await getEntitlements(stripe, customer, { storage: plans.storage })).storage;
}

module.exports = { hasStorageEntitlement, summary, checkout, portal, lifetimeLicense, signLicense, getEntitlements, validPrice };
