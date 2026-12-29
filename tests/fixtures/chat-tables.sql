-- The tables of the chat app (t4a-chat) that this app reads and writes through
-- CHAT_DATABASE_URL. For tests and local development only: in production t4a-chat's own
-- migrations create them.
CREATE TABLE conversations (
  id             text PRIMARY KEY,
  user_id        text,
  title          text,
  messages       jsonb,
  model          text,
  total_cost_usd double precision,
  created_at     timestamptz,
  updated_at     timestamptz
);
CREATE INDEX conversations_user_updated_idx ON conversations (user_id, updated_at DESC);

CREATE TABLE user_usage (
  user_id               text,
  model_id              text,
  conversation_count    int,
  input_tokens          bigint,
  output_tokens         bigint,
  cache_read_tokens     bigint,
  cache_creation_tokens bigint,
  total_cost_usd        double precision,
  PRIMARY KEY (user_id, model_id)
);

CREATE TABLE user_limits (
  user_id           text PRIMARY KEY,
  limit_usd         double precision,
  period            text,
  current_spend_usd double precision,
  period_start      timestamptz,
  updated_at        timestamptz
);
