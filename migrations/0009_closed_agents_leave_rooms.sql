-- A closed temporary agent leaves its owner's rooms. Its agents row stays (so
-- its name still resolves) and so do its messages, which live in the room's
-- Durable Object. Without this a shared room gains a dead member per closed
-- worktree, and everything that reads its members reads them all, forever.
--
-- Only an integration's agents, and only ordinary rooms of the same owner: a
-- DM needs its members to be named, and a membership in someone else's room is
-- what lets the owner still see that room.
--
-- A trigger, so every way to revoke an agent (integration, owner, admin,
-- expiry) is covered.
CREATE TRIGGER agents_revoked_leave_rooms AFTER UPDATE OF status ON agents
WHEN NEW.status = 'revoked' AND NEW.integration_id IS NOT NULL
BEGIN
  DELETE FROM memberships WHERE agent_id = NEW.id AND EXISTS (
    SELECT 1 FROM rooms r WHERE r.id = memberships.room_id
      AND r.kind = 'room' AND r.human_owner IS NULL AND r.created_by = NEW.owner_id);
END;

-- The ones already closed.
DELETE FROM memberships WHERE EXISTS (
  SELECT 1 FROM agents a JOIN rooms r ON r.id = memberships.room_id
  WHERE a.id = memberships.agent_id AND a.status = 'revoked' AND a.integration_id IS NOT NULL
    AND r.kind = 'room' AND r.human_owner IS NULL AND r.created_by = a.owner_id);
