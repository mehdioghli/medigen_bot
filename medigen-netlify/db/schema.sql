-- Medigen Telegram bot schema for Neon PostgreSQL.
-- Run this once in Neon SQL Editor before connecting the bot.

CREATE TABLE IF NOT EXISTS tg_users (
  id BIGSERIAL PRIMARY KEY,
  telegram_id BIGINT NOT NULL UNIQUE,
  username VARCHAR(255),
  first_name VARCHAR(255),
  role VARCHAR(16) NOT NULL DEFAULT 'student' CHECK (role IN ('student','teacher','admin')),
  is_blocked BOOLEAN NOT NULL DEFAULT FALSE,
  last_result_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS tg_users_role_idx ON tg_users(role);
CREATE INDEX IF NOT EXISTS tg_users_blocked_idx ON tg_users(is_blocked);

CREATE TABLE IF NOT EXISTS tg_required_channels (
  id BIGSERIAL PRIMARY KEY,
  chat_id VARCHAR(100) NOT NULL UNIQUE,
  title VARCHAR(255) NOT NULL,
  invite_link VARCHAR(500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tg_channel_groups (
  id BIGSERIAL PRIMARY KEY,
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('mother','child')),
  chat_id VARCHAR(100) NOT NULL UNIQUE,
  title VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS tg_channel_groups_kind_idx ON tg_channel_groups(kind);

CREATE TABLE IF NOT EXISTS tg_menu_items (
  id BIGSERIAL PRIMARY KEY,
  parent_id BIGINT REFERENCES tg_menu_items(id) ON DELETE CASCADE,
  title VARCHAR(255) NOT NULL,
  content_type VARCHAR(16) NOT NULL DEFAULT 'menu' CHECK (content_type IN ('menu','text','photo','video','document','audio','voice','animation')),
  content_text TEXT,
  file_id VARCHAR(500),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS tg_menu_parent_idx ON tg_menu_items(parent_id);

CREATE TABLE IF NOT EXISTS tg_result_exams (
  id BIGSERIAL PRIMARY KEY,
  title VARCHAR(255) NOT NULL UNIQUE,
  filename VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tg_result_submissions (
  id BIGSERIAL PRIMARY KEY,
  exam_id BIGINT NOT NULL REFERENCES tg_result_exams(id) ON DELETE CASCADE,
  telegram_id BIGINT NOT NULL,
  student_name VARCHAR(255) NOT NULL,
  raw_text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS tg_result_submissions_exam_idx ON tg_result_submissions(exam_id);
CREATE INDEX IF NOT EXISTS tg_result_submissions_user_idx ON tg_result_submissions(telegram_id);

CREATE TABLE IF NOT EXISTS tg_updates (
  update_id BIGINT PRIMARY KEY,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tg_bot_state (
  telegram_id BIGINT PRIMARY KEY,
  state_value VARCHAR(100) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
