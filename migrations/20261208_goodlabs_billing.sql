CREATE TABLE IF NOT EXISTS goodlabs_billing_customers (
  owner_user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  stripe_customer_id TEXT UNIQUE NOT NULL
);
