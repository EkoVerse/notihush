CREATE TABLE users (
  id INTEGER PRIMARY KEY,              -- GitHub's permanent account number
  login TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'free',
  interest TEXT,                       -- plan the user asked to hear about
  token TEXT NOT NULL,                 -- encrypted
  refresh_token TEXT,                  -- encrypted
  token_expires_at INTEGER,
  rules TEXT NOT NULL DEFAULT '[]',
  rules_version INTEGER NOT NULL DEFAULT 1,
  apply INTEGER NOT NULL DEFAULT 0,    -- 0 = preview only
  wait_minutes INTEGER NOT NULL DEFAULT 60,
  problem TEXT,                        -- 'login', 'permission' or 'temporary'
  problem_text TEXT,
  last_modified TEXT,
  resume_before TEXT,                  -- where to continue in a very large inbox
  last_check_at INTEGER,
  next_check_at INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX users_due ON users (next_check_at);

CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  thread_updated_at TEXT NOT NULL,
  reason TEXT NOT NULL,
  title TEXT NOT NULL,                 -- encrypted, because titles can be private
  repo TEXT NOT NULL,
  link TEXT NOT NULL,
  action TEXT NOT NULL,
  why TEXT NOT NULL,
  status TEXT NOT NULL,                -- preview, waiting, muted, undone, cancelled
  due_at INTEGER,                      -- when a waiting item will be marked done
  draft_url TEXT,                      -- set while a muted draft is not ready yet
  draft_checked_at INTEGER,
  ready_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, thread_id, thread_updated_at)
);
CREATE INDEX events_user ON events (user_id, id DESC);
CREATE INDEX events_waiting ON events (user_id, due_at) WHERE status = 'waiting';
CREATE INDEX events_drafts ON events (user_id, draft_checked_at) WHERE draft_url IS NOT NULL;

CREATE TABLE kept_threads (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  PRIMARY KEY (user_id, thread_id)
);

-- Threads already looked at, so we do not ask GitHub about them again.
CREATE TABLE seen_threads (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  thread_updated_at TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, thread_id)
);

CREATE TABLE teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  owner_id INTEGER NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  rules TEXT NOT NULL DEFAULT '[]',
  invite_hash TEXT UNIQUE
);
CREATE TABLE team_members (
  user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  team_id INTEGER NOT NULL REFERENCES teams (id) ON DELETE CASCADE
);
CREATE INDEX team_members_team ON team_members (team_id);
