CREATE TABLE accounts (
  id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('google','apple')),
  subject TEXT NOT NULL,
  email TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(provider, subject)
);
CREATE TABLE sessions (
  digest TEXT PRIMARY KEY NOT NULL,
  account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(account);
CREATE INDEX sessions_expiry ON sessions(expires);
CREATE TABLE login_attempts (
  state TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL,
  challenge TEXT NOT NULL UNIQUE,
  nonce TEXT NOT NULL,
  deletion TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  sealed_code TEXT,
  expires INTEGER NOT NULL
);
CREATE INDEX attempts_user ON login_attempts(deletion);
CREATE INDEX attempts_expiry ON login_attempts(expires);
