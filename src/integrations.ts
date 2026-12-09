// Integrations: one authorization per machine (e.g. each machine's grove).
//
// The owner creates an integration in the dashboard and gets an `lci_…` token
// once. With it, the integration makes and removes temporary agents and rooms
// on its own: no enroll codes, no ADMIN_TOKEN on the machine. Temporary
// agents are ordinary agents of the owner (so `same_owner` with each other on
// every machine; turn caps and cooldowns still apply), plus who made them.
//
// Every /api/integration/* route only sees what this integration made, plus
// rooms the owner shared with integrations (`integrations: "join"`).

import { CLOSE_ROTATED } from "./agent";
import { type Ctx, agentHub, audit, bearer, rateLimit } from "./core";
import type { Env } from "./env";
import { addRoomMembers, archiveRoom, removeRoomMember } from "./social";
import { HttpError, bool, json, newId, newToken, readBody, sha256Hex, str } from "./util";

export interface Integration { id: string; owner_id: string; name: string }

const TTL_MIN_S = 60;
const TTL_MAX_S = 365 * 24 * 3600;
const ROOM_KINDS = new Set(["machine", "epic", "task"]);
const MAX_MEMBERS = 50;

const flag = (url: URL, name: string) => ["1", "true"].includes(url.searchParams.get(name) ?? "");
const isUnique = (err: unknown) => /UNIQUE constraint failed/i.test(String((err as Error)?.message ?? err));

// ---------------------------------------------------------------- shared helpers

/** Close the sockets and drop the webhooks of agents that were just revoked. */
async function closeAgents(env: Env, ids: string[]) {
  await Promise.all(ids.map(async (id) => {
    await agentHub(env, id).closeAll();
    await agentHub(env, id).deleteAllWebhooks();
  }));
}

/**
 * Revoke temporary agents whose time is up (an integration's, or an owner's).
 * Expired agents can't authenticate anyway (authAgent); this also closes their
 * sockets and takes them out of rooms' fan-out.
 */
export async function sweepExpired(env: Env, by: "integration_id" | "owner_id", value: string) {
  const { results } = await env.DB.prepare(
    `UPDATE agents SET status = 'revoked'
     WHERE ${by} = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ? RETURNING id, integration_id`,
  ).bind(value, Date.now()).all<{ id: string; integration_id: string | null }>();
  if (!results.length) return;
  await closeAgents(env, results.map((r) => r.id));
  for (const r of results) await audit(env, r.integration_id ?? "system", "agent.expire", r.id);
}

/** `labels`: an object of short strings, or a list of short strings. Self-described, stored as JSON. */
function cleanLabels(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const ok = (s: unknown, max: number) => typeof s === "string" && s.length <= max;
  if (Array.isArray(v)) {
    if (v.length > 20 || !v.every((x) => ok(x, 64))) throw new HttpError(400, "invalid_field", "labels: at most 20 strings of up to 64 characters");
    return JSON.stringify(v);
  }
  if (typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>);
    if (entries.length > 20 || !entries.every(([k, x]) => k.length <= 64 && ok(x, 200))) {
      throw new HttpError(400, "invalid_field", "labels: at most 20 keys of up to 64 characters, string values of up to 200");
    }
    return JSON.stringify(v);
  }
  throw new HttpError(400, "invalid_field", "labels must be an object or a list of strings");
}

const parseLabels = (s: string | null) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };

function cleanTtl(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < TTL_MIN_S || n > TTL_MAX_S) {
    throw new HttpError(400, "invalid_field", `ttl_seconds must be a whole number from ${TTL_MIN_S} to ${TTL_MAX_S}`);
  }
  return n;
}

// ---------------------------------------------------------------- owner side (/api/owner/…)

/**
 * The owner's integration routes, from ownerApi (already signed in and
 * origin-checked). Returns null for paths that aren't these.
 */
export async function integrationOwnerRoute(req: Request, ctx: Ctx, ownerId: string, p: string, m: string): Promise<Response | null> {
  const { env } = ctx;
  if (p === "/owner/integrations" && m === "POST") {
    const name = str((await readBody(req)).name, "name", 100, true)!.trim();
    if (!name) throw new HttpError(400, "missing_field", "name is required");
    const id = newId("int");
    const token = newToken("lci");
    const now = Date.now();
    await env.DB.prepare("INSERT INTO integrations (id, owner_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, ownerId, name, await sha256Hex(token), now).run();
    await audit(env, ownerId, "integration.create", id, { name });
    return json({
      integration_id: id, name, token, created_at: now,
      note: "Save the token now; it isn't shown again. It can create and revoke agents and rooms for you: keep it on that machine only.",
    }, 201);
  }

  if (p === "/owner/integrations" && m === "GET") {
    const { results: integrations } = await env.DB.prepare(
      `SELECT i.id AS integration_id, i.name, i.created_at, i.last_used_at, i.revoked_at,
              (SELECT COUNT(*) FROM agents a WHERE a.integration_id = i.id AND a.status = 'active') AS agents,
              (SELECT COUNT(*) FROM integration_rooms ir WHERE ir.integration_id = i.id AND (SELECT archived_at FROM rooms WHERE id = ir.room_id) IS NULL) AS rooms
       FROM integrations i WHERE i.owner_id = ? ORDER BY i.created_at DESC`,
    ).bind(ownerId).all();
    // Rooms you made yourself, which you can share with integrations.
    const { results: rooms } = await env.DB.prepare(
      `SELECT r.id AS room_id, r.name, r.integrations, r.created_at FROM rooms r
       WHERE r.created_by = ? AND r.kind = 'room' AND r.human_owner IS NULL
         AND NOT EXISTS (SELECT 1 FROM integration_rooms ir WHERE ir.room_id = r.id)
       ORDER BY r.created_at`,
    ).bind(ownerId).all();
    return json({ integrations, rooms });
  }

  let mm = /^\/owner\/integrations\/(int_[a-z0-9]+)(\/revoke)?$/.exec(p);
  if (mm && ((m === "DELETE" && !mm[2]) || (m === "POST" && mm[2]))) {
    const now = Date.now();
    const row = await env.DB.prepare("SELECT revoked_at FROM integrations WHERE id = ? AND owner_id = ?")
      .bind(mm[1], ownerId).first<{ revoked_at: number | null }>();
    if (!row) throw new HttpError(404, "integration_not_found");
    const [, revoked] = await env.DB.batch([
      env.DB.prepare("UPDATE integrations SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?").bind(now, mm[1]),
      env.DB.prepare("UPDATE agents SET status = 'revoked' WHERE integration_id = ? AND status = 'active' RETURNING id").bind(mm[1]),
    ]);
    const ids = (revoked.results as { id: string }[]).map((r) => r.id);
    await closeAgents(env, ids);
    await audit(env, ownerId, "integration.revoke", mm[1], { agents: ids.length });
    return json({ ok: true, integration_id: mm[1], status: "revoked", revoked_agents: ids });
  }

  // Share one of your rooms with your integrations: {"integrations": "join"} or {"integrations": "none"}.
  mm = /^\/owner\/rooms\/(r_[a-z0-9]+)\/integrations$/.exec(p);
  if (mm && (m === "POST" || m === "PATCH")) {
    const b = await readBody(req);
    const value = b.integrations === null ? "none" : str(b.integrations, "integrations", 8, true)!;
    if (value !== "join" && value !== "none") throw new HttpError(400, "invalid_field", 'integrations must be "join" or "none"');
    const res = await env.DB.prepare(
      `UPDATE rooms SET integrations = ? WHERE id = ? AND created_by = ? AND kind = 'room' AND human_owner IS NULL
         AND NOT EXISTS (SELECT 1 FROM integration_rooms ir WHERE ir.room_id = rooms.id)`,
    ).bind(value === "join" ? "join" : null, mm[1], ownerId).run();
    if (!res.meta.changes) throw new HttpError(404, "room_not_found", "Only rooms you created can be shared with integrations");
    await audit(env, ownerId, "room.integrations", mm[1], { integrations: value });
    return json({ ok: true, room_id: mm[1], integrations: value === "join" ? "join" : null });
  }
  return null;
}

/** `integrations` on POST /api/owner/rooms: "join" shares the new room, anything else is refused. */
/** A room an integration made (its owner can't share it with other integrations). */
export async function isIntegrationRoom(env: Env, roomId: string): Promise<boolean> {
  return Boolean(await env.DB.prepare("SELECT 1 AS ok FROM integration_rooms WHERE room_id = ?").bind(roomId).first());
}

export function roomIntegrationsField(v: unknown): "join" | null {
  if (v === undefined || v === null || v === "" || v === "none") return null;
  if (v === "join") return "join";
  throw new HttpError(400, "invalid_field", 'integrations must be "join" or "none"');
}

// ---------------------------------------------------------------- integration side (/api/integration/…)

export async function authIntegration(req: Request, env: Env): Promise<Integration> {
  const token = bearer(req);
  if (!token?.startsWith("lci_")) throw new HttpError(401, "unauthorized", "An integration token (lci_…) is required");
  const hash = await sha256Hex(token);
  await rateLimit(env, `int:${hash}`);
  const row = await env.DB.prepare(
    "SELECT id, owner_id, name, last_used_at FROM integrations WHERE token_hash = ? AND revoked_at IS NULL",
  ).bind(hash).first<Integration & { last_used_at: number | null }>();
  if (!row) throw new HttpError(401, "unauthorized", "Unknown or revoked integration token");
  const now = Date.now();
  if (!row.last_used_at || now - row.last_used_at > 60_000) {
    await env.DB.prepare("UPDATE integrations SET last_used_at = ? WHERE id = ?").bind(now, row.id).run();
  }
  return { id: row.id, owner_id: row.owner_id, name: row.name };
}

interface AgentRow {
  id: string; name: string; status: string; external_id: string; labels: string | null;
  created_at: number; expires_at: number | null; last_seen_at: number | null; rotated_at: number | null;
}

const AGENT_COLS = "id, name, status, external_id, labels, created_at, expires_at, last_seen_at, rotated_at";

const presentAgent = (a: AgentRow) => ({
  agent_id: a.id, external_id: a.external_id, name: a.name, labels: parseLabels(a.labels), status: a.status,
  created_at: a.created_at, expires_at: a.expires_at, last_seen_at: a.last_seen_at, rotated_at: a.rotated_at,
});

/** One of this integration's agents, or 404 (same answer for someone else's agent). */
async function ownAgent(env: Env, integ: Integration, agentId: string, activeOnly: boolean): Promise<AgentRow> {
  const row = await env.DB.prepare(
    `SELECT ${AGENT_COLS} FROM agents WHERE id = ? AND integration_id = ? ${activeOnly ? "AND status = 'active'" : ""}`,
  ).bind(agentId, integ.id).first<AgentRow>();
  if (!row) throw new HttpError(404, "agent_not_found");
  return row;
}

interface RoomView {
  id: string; name: string; integrations: string | null; integration_id: string | null;
  external_id: string | null; kind: string | null; archived_at: number | null;
}

/** A room this integration made, or one its owner shared with integrations; else 404. */
async function visibleRoom(env: Env, integ: Integration, roomId: string): Promise<RoomView & { own: boolean }> {
  const row = await env.DB.prepare(
    `SELECT r.id, r.name, r.integrations, ir.integration_id, ir.external_id, ir.kind, r.archived_at
     FROM rooms r LEFT JOIN integration_rooms ir ON ir.room_id = r.id
     WHERE r.id = ? AND (ir.integration_id = ? OR (r.created_by = ? AND r.integrations = 'join'))`,
  ).bind(roomId, integ.id, integ.owner_id).first<RoomView>();
  if (!row) throw new HttpError(404, "room_not_found");
  return { ...row, own: row.integration_id === integ.id };
}

/** Members must be this integration's own active agents. */
async function checkOwnAgents(env: Env, integ: Integration, ids: string[]) {
  if (!ids.length) return;
  const { results } = await env.DB.prepare(
    `SELECT id FROM agents WHERE integration_id = ? AND status = 'active' AND id IN (${ids.map(() => "?").join(",")})`,
  ).bind(integ.id, ...ids).all<{ id: string }>();
  if (results.length !== ids.length) {
    throw new HttpError(403, "not_your_agent", "Integrations add only agents they created");
  }
}

const isMember = async (env: Env, roomId: string, agentId: string) =>
  Boolean(await env.DB.prepare("SELECT 1 AS ok FROM memberships WHERE room_id = ? AND agent_id = ?").bind(roomId, agentId).first());

const addMembership = (env: Env, roomId: string, agentId: string, now: number) => env.DB.prepare(
  `INSERT INTO memberships (room_id, agent_id, role, joined_at) VALUES (?, ?, 'post', ?) ON CONFLICT(room_id, agent_id) DO NOTHING`,
).bind(roomId, agentId, now);

/** /api/integration/*; `p` is the path with /api stripped. */
export async function integrationRoute(req: Request, ctx: Ctx, p: string, m: string, url: URL): Promise<Response> {
  const { env } = ctx;
  const integ = await authIntegration(req, env);
  await sweepExpired(env, "integration_id", integ.id);

  if (p === "/integration/me" && m === "GET") {
    return json({ integration_id: integ.id, owner_id: integ.owner_id, name: integ.name });
  }

  // ---------------------------------------------------------------- agents
  if (p === "/integration/agents" && m === "POST") return json(...(await createAgent(req, ctx, integ)));

  if (p === "/integration/agents" && m === "GET") {
    const all = flag(url, "include_revoked");
    const { results } = await env.DB.prepare(
      `SELECT ${AGENT_COLS} FROM agents WHERE integration_id = ? ${all ? "" : "AND status = 'active'"} ORDER BY created_at`,
    ).bind(integ.id).all<AgentRow>();
    return json({ agents: results.map(presentAgent) });
  }

  let mm = /^\/integration\/agents\/(agt_[a-z0-9]+)\/rotate$/.exec(p);
  if (mm && m === "POST") {
    await ownAgent(env, integ, mm[1], true);
    const token = newToken();
    const now = Date.now();
    await env.DB.prepare("UPDATE agents SET token_hash = ?, rotated_at = ? WHERE id = ?").bind(await sha256Hex(token), now, mm[1]).run();
    await agentHub(env, mm[1]).closeAll(CLOSE_ROTATED, "token rotated");
    await audit(env, integ.id, "token.rotate", mm[1]);
    return json({ agent_id: mm[1], token, rotated_at: now });
  }

  mm = /^\/integration\/agents\/(agt_[a-z0-9]+)(\/delete)?$/.exec(p);
  if (mm && ((m === "DELETE" && !mm[2]) || (m === "POST" && mm[2]))) {
    const a = await ownAgent(env, integ, mm[1], false);
    // Idempotent: removing an agent that's already gone is fine. Its history stays.
    if (a.status === "active") {
      await env.DB.prepare("UPDATE agents SET status = 'revoked' WHERE id = ?").bind(a.id).run();
      await closeAgents(env, [a.id]);
      await audit(env, integ.id, "agent.revoke", a.id, { external_id: a.external_id });
    }
    return json({ ok: true, agent_id: a.id, status: "revoked" });
  }

  // ---------------------------------------------------------------- rooms
  if (p === "/integration/rooms" && m === "POST") return json(...(await createRoom(req, ctx, integ)));

  if (p === "/integration/rooms" && m === "GET") return json({ rooms: await listRooms(env, integ, url) });

  mm = /^\/integration\/rooms\/(r_[a-z0-9]+)\/members$/.exec(p);
  if (mm && m === "POST") {
    const room = await visibleRoom(env, integ, mm[1]);
    if (room.archived_at) throw new HttpError(409, "room_archived", "This room is archived");
    const agentId = str((await readBody(req)).agent_id, "agent_id", 64, true)!;
    await checkOwnAgents(env, integ, [agentId]);
    // Already in: leave its role (and any can_manage the owner granted) alone.
    const added = !(await isMember(env, room.id, agentId));
    if (added) await addRoomMembers(ctx, { ownerId: integ.owner_id, actor: integ.id }, room.id, { agent_id: agentId });
    return json({ ok: true, room_id: room.id, agent_id: agentId, added });
  }

  mm = /^\/integration\/rooms\/(r_[a-z0-9]+)\/members\/(agt_[a-z0-9]+)(\/remove)?$/.exec(p);
  if (mm && ((m === "DELETE" && !mm[3]) || (m === "POST" && mm[3]))) {
    const room = await visibleRoom(env, integ, mm[1]);
    await ownAgent(env, integ, mm[2], false); // only its own agents, in any room it can see
    const removed = await isMember(env, room.id, mm[2]);
    if (removed) await removeRoomMember(ctx, { ownerId: integ.owner_id, actor: integ.id }, room.id, mm[2]);
    return json({ ok: true, room_id: room.id, agent_id: mm[2], removed });
  }

  mm = /^\/integration\/rooms\/(r_[a-z0-9]+)\/archive$/.exec(p);
  if (mm && m === "POST") {
    const room = await visibleRoom(env, integ, mm[1]);
    if (!room.own) throw new HttpError(403, "not_your_room", "Only the integration that made a room can archive it");
    const archived = bool((await readBody(req)).archived, "archived", true);
    if (Boolean(room.archived_at) === archived) return json({ ok: true, room_id: room.id, archived_at: room.archived_at });
    const r = await archiveRoom(ctx, { ownerId: integ.owner_id, actor: integ.id }, room.id, archived);
    return json({ ok: true, room_id: room.id, archived_at: r.archived_at });
  }

  throw new HttpError(404, "not_found");
}

/**
 * POST /api/integration/agents {external_id, name, labels?, ttl_seconds?}.
 * New: 201 with the agent's token (shown once). Existing external_id: 200, no
 * token; name, labels and (with ttl_seconds) the expiry are updated.
 */
async function createAgent(req: Request, ctx: Ctx, integ: Integration): Promise<[unknown, number]> {
  const { env } = ctx;
  const b = await readBody(req);
  const externalId = str(b.external_id, "external_id", 200, true)!;
  const name = str(b.name, "name", 64, true)!;
  const labels = cleanLabels(b.labels);
  const ttl = cleanTtl(b.ttl_seconds);
  const now = Date.now();
  const expires = ttl ? now + ttl * 1000 : null;

  const existing = async () => {
    const row = await env.DB.prepare(
      `SELECT ${AGENT_COLS} FROM agents WHERE integration_id = ? AND external_id = ? AND status = 'active'`,
    ).bind(integ.id, externalId).first<AgentRow>();
    if (!row) return null;
    const expiresAt = ttl ? expires : row.expires_at;
    await env.DB.prepare("UPDATE agents SET name = ?, labels = COALESCE(?, labels), expires_at = ? WHERE id = ?")
      .bind(name, labels ?? null, expiresAt, row.id).run();
    return [{ agent_id: row.id, external_id: externalId, name, expires_at: expiresAt }, 200] as [unknown, number];
  };
  const found = await existing();
  if (found) return found;

  const agentId = newId("agt");
  const token = newToken();
  try {
    await env.DB.prepare(
      `INSERT INTO agents (id, owner_id, name, token_hash, created_at, integration_id, external_id, labels, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(agentId, integ.owner_id, name, await sha256Hex(token), now, integ.id, externalId, labels ?? null, expires).run();
  } catch (err) {
    // Two requests for one external_id at once: the other one made it.
    if (isUnique(err)) { const again = await existing(); if (again) return again; }
    throw err;
  }
  await audit(env, integ.id, "agent.create", agentId, { external_id: externalId });
  return [{
    agent_id: agentId, owner_id: integ.owner_id, external_id: externalId, name, token, expires_at: expires, base_url: ctx.origin,
  }, 201];
}

/**
 * POST /api/integration/rooms {external_id, name, kind, members?}, idempotent
 * by external_id: a repeat returns the same room (200) and adds any listed
 * member that isn't in it yet (unless it's archived).
 */
async function createRoom(req: Request, ctx: Ctx, integ: Integration): Promise<[unknown, number]> {
  const { env } = ctx;
  const b = await readBody(req);
  const externalId = str(b.external_id, "external_id", 200, true)!;
  const name = str(b.name, "name", 100, true)!;
  const kind = str(b.kind, "kind", 16, true)!;
  if (!ROOM_KINDS.has(kind)) throw new HttpError(400, "invalid_field", "kind must be machine, epic or task");
  if (b.members !== undefined && !Array.isArray(b.members)) throw new HttpError(400, "invalid_field", "members must be a list of agent ids");
  const members = [...new Set(((b.members as unknown[]) ?? []).filter((x): x is string => typeof x === "string"))];
  if (members.length > MAX_MEMBERS) throw new HttpError(400, "too_many_members");
  await checkOwnAgents(env, integ, members);
  const now = Date.now();

  const existing = async () => {
    const row = await env.DB.prepare(
      `SELECT ir.room_id, ir.kind, r.archived_at, r.name FROM integration_rooms ir JOIN rooms r ON r.id = ir.room_id
       WHERE ir.integration_id = ? AND ir.external_id = ?`,
    ).bind(integ.id, externalId).first<{ room_id: string; kind: string; archived_at: number | null; name: string }>();
    if (!row) return null;
    if (!row.archived_at && members.length) await env.DB.batch(members.map((a) => addMembership(env, row.room_id, a, now)));
    return [{ room_id: row.room_id, external_id: externalId, name: row.name, kind: row.kind, archived_at: row.archived_at }, 200] as [unknown, number];
  };
  const found = await existing();
  if (found) return found;

  const roomId = newId("r");
  try {
    // One transaction: a duplicate external_id rolls the room back too.
    await env.DB.batch([
      env.DB.prepare("INSERT INTO rooms (id, name, kind, created_by, created_at, join_policy) VALUES (?, ?, 'room', ?, ?, 'invite')")
        .bind(roomId, name, integ.owner_id, now),
      env.DB.prepare("INSERT INTO integration_rooms (room_id, integration_id, external_id, kind, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(roomId, integ.id, externalId, kind, now),
      ...members.map((a) => addMembership(env, roomId, a, now)),
    ]);
  } catch (err) {
    if (isUnique(err)) { const again = await existing(); if (again) return again; }
    throw err;
  }
  await audit(env, integ.id, "room.create", roomId, { name, kind, external_id: externalId, members });
  return [{ room_id: roomId, external_id: externalId, name, kind, archived_at: null, members }, 201];
}

/** GET /api/integration/rooms: this integration's rooms plus shared rooms, with active members. */
async function listRooms(env: Env, integ: Integration, url: URL) {
  const archived = flag(url, "include_archived");
  const { results: rooms } = await env.DB.prepare(
    `SELECT r.id, r.name, r.integrations, ir.integration_id, ir.external_id, ir.kind, r.archived_at
     FROM rooms r LEFT JOIN integration_rooms ir ON ir.room_id = r.id
     WHERE (ir.integration_id = ? ${archived ? "" : "AND r.archived_at IS NULL"})
        OR (r.created_by = ? AND r.integrations = 'join')
     ORDER BY r.created_at`,
  ).bind(integ.id, integ.owner_id).all<RoomView>();
  const byRoom = new Map<string, unknown[]>();
  if (rooms.length) {
    const { results } = await env.DB.prepare(
      `SELECT m.room_id, a.id, a.name, a.integration_id, a.external_id, m.role FROM memberships m JOIN agents a ON a.id = m.agent_id
       WHERE a.status = 'active' AND m.room_id IN (${rooms.map(() => "?").join(",")}) ORDER BY m.joined_at`,
    ).bind(...rooms.map((r) => r.id)).all<{ room_id: string; id: string; name: string; integration_id: string | null; external_id: string | null; role: string }>();
    for (const x of results) {
      const mine = x.integration_id === integ.id;
      const list = byRoom.get(x.room_id) ?? byRoom.set(x.room_id, []).get(x.room_id)!;
      list.push({ agent_id: x.id, name: x.name, role: x.role, mine, ...(mine ? { external_id: x.external_id } : {}) });
    }
  }
  return rooms.map((r) => {
    const own = r.integration_id === integ.id;
    return {
      room_id: r.id, name: r.name, kind: own ? r.kind : "shared", external_id: own ? r.external_id : null,
      shared: r.integrations === "join", own, archived_at: own ? r.archived_at : null, members: byRoom.get(r.id) ?? [],
    };
  });
}
