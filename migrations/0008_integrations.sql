-- Integrations: one authorization per machine (e.g. a grove), so it can make
-- and remove temporary agents and rooms itself, with no enroll codes and no
-- ADMIN_TOKEN on the machine. The owner creates one in the dashboard and sees
-- its token once; revoking it revokes every agent it made.

CREATE TABLE integrations (
  id            TEXT PRIMARY KEY,          -- 'int_…'
  owner_id      TEXT NOT NULL REFERENCES owners(id),
  name          TEXT NOT NULL,             -- e.g. 'grove: core-node'
  token_hash    TEXT NOT NULL UNIQUE,      -- sha256 hex of the lci_… bearer token
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  revoked_at    INTEGER
);
CREATE INDEX integrations_owner ON integrations(owner_id);

-- Temporary agents: ordinary agents of the owner, plus who made them. An
-- integration's external_id ('<machine>/<repo>/<folder>') names at most one
-- active agent; a revoked one keeps its row and history.
ALTER TABLE agents ADD COLUMN integration_id TEXT;
ALTER TABLE agents ADD COLUMN external_id TEXT;
ALTER TABLE agents ADD COLUMN labels TEXT;          -- small JSON, self-described
ALTER TABLE agents ADD COLUMN expires_at INTEGER;   -- NULL = no expiry
CREATE UNIQUE INDEX agents_integration_external ON agents(integration_id, external_id)
  WHERE integration_id IS NOT NULL AND status = 'active';

-- Rooms an integration made, by its own external id ('grove-<machine>',
-- 'epic-<repo>-<key>', …). The room itself is an ordinary room of the owner;
-- archiving uses rooms.archived_at.
CREATE TABLE integration_rooms (
  room_id         TEXT PRIMARY KEY REFERENCES rooms(id),
  integration_id  TEXT NOT NULL REFERENCES integrations(id),
  external_id     TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('machine', 'epic', 'task')),
  created_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX integration_rooms_external ON integration_rooms(integration_id, external_id);

-- A room its owner shares with integrations ('join'): any of the owner's
-- integrations may add and remove its own agents there (the cross-machine 'grove' room).
ALTER TABLE rooms ADD COLUMN integrations TEXT CHECK (integrations IN ('join'));
