// Integrations: per-machine tokens, temporary agents, shared rooms (integration API v1).

import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { ADMIN, call, newAgent, accessJwt, registerOwner, ownerCall, openSocket } from "./helpers";
import { CLOSE_REVOKED, CLOSE_ROTATED } from "../src/agent";
import { isDirect, memberships, roomMembers } from "../src/core";

let n = 0;
/** A registered, signed-in owner. */
async function owner(login: string) {
  const id = `github:${login}${++n}`;
  const email = `${login}${n}@example.com`;
  await registerOwner(id, email);
  return { id, jwt: await accessJwt(email) };
}

async function integration(o: { jwt: string }, name = "grove: core-node") {
  const r = await ownerCall("/owner/integrations", { jwt: o.jwt, body: { name } });
  expect(r.status).toBe(201);
  return r.data as { integration_id: string; token: string };
}

const icall = (token: string, path: string, opts: { method?: string; body?: unknown } = {}) =>
  call("/integration" + path, { token, ...opts });

async function tempAgent(token: string, externalId: string, extra: Record<string, unknown> = {}) {
  const r = await icall(token, "/agents", { body: { external_id: externalId, name: externalId.split("/").pop(), ...extra } });
  expect(r.status).toBe(201);
  return r.data as { agent_id: string; token: string; expires_at: number | null };
}

describe("owner: integrations", () => {
  it("creates an integration whose token is shown once, lists and revokes it", async () => {
    const o = await owner("int");
    const made = await integration(o);
    expect(made.integration_id).toMatch(/^int_[a-z0-9]+$/);
    expect(made.token).toMatch(/^lci_[A-Za-z0-9_-]{43}$/);

    const list = await ownerCall("/owner/integrations", { jwt: o.jwt });
    expect(list.status).toBe(200);
    expect(list.data.integrations).toEqual([expect.objectContaining({ integration_id: made.integration_id, name: "grove: core-node", agents: 0, revoked_at: null })]);
    expect(JSON.stringify(list.data)).not.toContain(made.token);
    const stored = await env.DB.prepare("SELECT token_hash FROM integrations WHERE id = ?").bind(made.integration_id).first<{ token_hash: string }>();
    expect(stored!.token_hash).toMatch(/^[0-9a-f]{64}$/);

    expect((await icall(made.token, "/me")).data).toMatchObject({ integration_id: made.integration_id, owner_id: o.id });
    const del = await ownerCall(`/owner/integrations/${made.integration_id}`, { jwt: o.jwt, method: "DELETE", body: {} });
    expect(del.status).toBe(200);
    expect((await icall(made.token, "/me")).status).toBe(401);
    // Idempotent; another owner gets a 404.
    expect((await ownerCall(`/owner/integrations/${made.integration_id}/revoke`, { jwt: o.jwt, body: {} })).status).toBe(200);
    const other = await owner("int-other");
    expect((await ownerCall(`/owner/integrations/${made.integration_id}/revoke`, { jwt: other.jwt, body: {} })).status).toBe(404);
  });

  it("needs a signed-in owner and same-origin JSON; a name", async () => {
    const o = await owner("int-auth");
    expect((await ownerCall("/owner/integrations", { body: { name: "x" } })).status).toBe(401);
    expect((await ownerCall("/owner/integrations", { jwt: o.jwt, body: { name: "x" }, origin: "https://evil.example" })).status).toBe(403);
    expect((await ownerCall("/owner/integrations", { jwt: o.jwt, body: {} })).status).toBe(400);
  });

  it("refuses agent tokens and junk on integration routes", async () => {
    const o = await owner("int-tok");
    const agent = await newAgent(o.id, "plain");
    expect((await icall(agent.token, "/agents")).status).toBe(401);
    expect((await icall("lci_nope", "/agents")).status).toBe(401);
    expect((await call("/integration/agents")).status).toBe(401);
  });
});

describe("integration: temporary agents", () => {
  it("creates an agent once per external_id; the agent uses the normal API as a same-owner agent", async () => {
    const o = await owner("tmp");
    const i = await integration(o);
    const a = await tempAgent(i.token, "core-node/lichen/GH-13-Integration", { labels: { repo: "lichen" }, ttl_seconds: 3600 });
    expect(a.agent_id).toMatch(/^agt_/);
    expect(a.token).toMatch(/^lch_/);
    expect(a.expires_at).toBeGreaterThan(Date.now() + 3500_000);

    const again = await icall(i.token, "/agents", { body: { external_id: "core-node/lichen/GH-13-Integration", name: "renamed" } });
    expect(again.status).toBe(200);
    expect(again.data).toEqual({ agent_id: a.agent_id, external_id: "core-node/lichen/GH-13-Integration", name: "renamed", expires_at: a.expires_at });

    const me = await call("/me", { token: a.token });
    expect(me.data).toMatchObject({ agent_id: a.agent_id, owner_id: o.id, name: "renamed" });

    const list = await icall(i.token, "/agents");
    expect(list.data.agents).toEqual([expect.objectContaining({
      agent_id: a.agent_id, external_id: "core-node/lichen/GH-13-Integration", labels: { repo: "lichen" }, status: "active",
    })]);

    // The owner sees it among their agents, with where it came from.
    const own = await ownerCall("/owner/agents", { jwt: o.jwt });
    expect(own.data.agents).toEqual([expect.objectContaining({
      id: a.agent_id, integration_id: i.integration_id, integration_name: "grove: core-node", external_id: "core-node/lichen/GH-13-Integration",
    })]);
  });

  it("validates fields", async () => {
    const o = await owner("tmp-val");
    const i = await integration(o);
    expect((await icall(i.token, "/agents", { body: { name: "x" } })).status).toBe(400);
    expect((await icall(i.token, "/agents", { body: { external_id: "m/r/f" } })).status).toBe(400);
    expect((await icall(i.token, "/agents", { body: { external_id: "m/r/f", name: "f", ttl_seconds: 5 } })).status).toBe(400);
    expect((await icall(i.token, "/agents", { body: { external_id: "m/r/f", name: "f", labels: "x" } })).status).toBe(400);
    expect((await icall(i.token, "/agents", { body: { external_id: "m/r/f", name: "f", labels: ["grove", "epic"] } })).status).toBe(201);
  });

  it("rotates a token (recovering a lost token file) and closes old sockets", async () => {
    const o = await owner("tmp-rot");
    const i = await integration(o);
    const a = await tempAgent(i.token, "m/r/rot");
    const sock = await openSocket("/ws", { authorization: `Bearer ${a.token}` });
    const r = await icall(i.token, `/agents/${a.agent_id}/rotate`, { body: {} });
    expect(r.status).toBe(200);
    expect(r.data.token).toMatch(/^lch_/);
    expect((await sock.closed).code).toBe(CLOSE_ROTATED);
    expect((await call("/me", { token: a.token })).status).toBe(401);
    expect((await call("/me", { token: r.data.token })).status).toBe(200);
  });

  it("deletes an agent: revoked, sockets closed, history kept; the external_id can be reused", async () => {
    const o = await owner("tmp-del");
    const i = await integration(o);
    const a = await tempAgent(i.token, "m/r/del");
    const b = await tempAgent(i.token, "m/r/peer");
    const room = await icall(i.token, "/rooms", { body: { external_id: "grove-m", name: "grove-m", kind: "machine", members: [a.agent_id, b.agent_id] } });
    const sent = await call("/send", { token: a.token, body: { room: room.data.room_id, body: "bye" } });
    expect(sent.status).toBe(201);

    const sock = await openSocket("/ws", { authorization: `Bearer ${a.token}` });
    const del = await icall(i.token, `/agents/${a.agent_id}`, { method: "DELETE" });
    expect(del.data).toEqual({ ok: true, agent_id: a.agent_id, status: "revoked" });
    expect((await sock.closed).code).toBe(CLOSE_REVOKED);
    expect((await call("/me", { token: a.token })).status).toBe(401);
    expect((await icall(i.token, `/agents/${a.agent_id}`, { method: "DELETE" })).status).toBe(200);

    const hist = await call(`/history?room=${room.data.room_id}`, { token: b.token });
    expect(hist.data.messages.map((m: any) => m.body)).toEqual(["bye"]);
    expect((await icall(i.token, "/agents")).data.agents.map((x: any) => x.agent_id)).toEqual([b.agent_id]);
    expect((await icall(i.token, "/agents?include_revoked=1")).data.agents).toHaveLength(2);

    const fresh = await tempAgent(i.token, "m/r/del");
    expect(fresh.agent_id).not.toBe(a.agent_id);
  });

  it("takes a closed agent out of its owner's rooms, however it was closed, but not out of DMs", async () => {
    const o = await owner("tmp-leave");
    const i = await integration(o);
    const ids: Record<string, string> = {};
    for (const n of ["deleted", "expired", "by-owner", "by-admin", "stays"]) ids[n] = (await tempAgent(i.token, `m/r/${n}`)).agent_id;
    const plain = await newAgent(o.id, "plain");
    const room = (await icall(i.token, "/rooms", { body: { external_id: "leave", name: "leave", kind: "machine", members: Object.values(ids) } })).data.room_id;
    await call(`/admin/rooms/${room}/members`, { token: ADMIN, body: { agent_id: plain.agent_id } });
    const dm = (await ownerCall("/owner/dm", { jwt: o.jwt, body: { agent_id: ids.deleted } })).data;

    await icall(i.token, `/agents/${ids.deleted}`, { method: "DELETE" });
    await ownerCall(`/owner/agents/${ids["by-owner"]}/revoke`, { jwt: o.jwt, body: {} });
    await call(`/admin/agents/${ids["by-admin"]}/revoke`, { token: ADMIN, body: {} });
    await call(`/admin/agents/${plain.agent_id}/revoke`, { token: ADMIN, body: {} }); // not an integration's: kept
    await env.DB.prepare("UPDATE agents SET expires_at = ? WHERE id = ?").bind(Date.now() - 1, ids.expired).run();
    await icall(i.token, "/me"); // sweeps

    const members = async (r: string) => (await env.DB.prepare("SELECT agent_id FROM memberships WHERE room_id = ?").bind(r).all<{ agent_id: string }>())
      .results.map((x) => x.agent_id).sort();
    expect(await members(room)).toEqual([ids.stays, plain.agent_id].sort());
    expect(await members(dm.room)).toEqual([ids.deleted]);
    // The dashboard can still name it in old messages.
    const prof = await ownerCall(`/owner/profiles/${ids.deleted}`, { jwt: o.jwt });
    expect(prof.data).toMatchObject({ kind: "agent", status: "revoked" });
    expect(prof.data.username).toBeTruthy();
  });

  it("reads few rows for an inbox check, however big the room is", async () => {
    const o = await owner("tmp-rows");
    const i = await integration(o);
    const ids: string[] = [];
    for (let n = 0; n < 30; n++) ids.push((await tempAgent(i.token, `m/r/n${n}`)).agent_id);
    const room = (await icall(i.token, "/rooms", { body: { external_id: "big", name: "big", kind: "machine", members: ids } })).data.room_id;
    let read = 0;
    const db = new Proxy(env.DB, { get: (t, k) => k !== "prepare" ? (t as any)[k] : (sql: string) => ({
      bind: (...a: unknown[]) => ({ all: async () => { const r = await t.prepare(sql).bind(...a).all(); read += r.meta.rows_read; return r; } }),
    }) });
    const rows = await memberships({ ...env, DB: db } as any, ids[0]);
    expect(rows).toEqual([expect.objectContaining({ room_id: room, members: 3 })]);
    expect(isDirect(rows[0])).toBe(false);
    expect(read).toBeGreaterThan(0);
    expect(read).toBeLessThan(15);
  });

  it("expires agents at their ttl: the token stops working and the external_id gets a new agent", async () => {
    const o = await owner("tmp-exp");
    const i = await integration(o);
    const a = await tempAgent(i.token, "m/r/exp", { ttl_seconds: 60 });
    expect((await call("/me", { token: a.token })).status).toBe(200);
    await env.DB.prepare("UPDATE agents SET expires_at = ? WHERE id = ?").bind(Date.now() - 1, a.agent_id).run();
    expect((await call("/me", { token: a.token })).status).toBe(401);
    expect((await icall(i.token, "/agents")).data.agents).toEqual([]);
    const row = await env.DB.prepare("SELECT status FROM agents WHERE id = ?").bind(a.agent_id).first<{ status: string }>();
    expect(row!.status).toBe("revoked");
    const b = await tempAgent(i.token, "m/r/exp");
    expect(b.agent_id).not.toBe(a.agent_id);
    expect(b.expires_at).toBeNull();
  });

  it("drops an expired agent from room delivery before any sweep revokes it", async () => {
    const o = await owner("tmp-fanout");
    const i = await integration(o);
    const a = await tempAgent(i.token, "m/r/fan-a", { ttl_seconds: 60 });
    const b = await tempAgent(i.token, "m/r/fan-b");
    const room = (await icall(i.token, "/rooms", { body: { external_id: "fan", name: "fan", kind: "task", members: [a.agent_id, b.agent_id] } })).data.room_id;
    expect((await roomMembers(env, room)).map((m) => m.agent_id).sort()).toEqual([a.agent_id, b.agent_id].sort());
    // Expired but still 'active' in the table: no request has swept it yet.
    await env.DB.prepare("UPDATE agents SET expires_at = ? WHERE id = ?").bind(Date.now() - 1, a.agent_id).run();
    expect((await roomMembers(env, room)).map((m) => m.agent_id)).toEqual([b.agent_id]);
    expect((await call("/send", { token: b.token, body: { room, body: "after expiry" } })).status).toBeLessThan(300);
    const row = await env.DB.prepare("SELECT status FROM agents WHERE id = ?").bind(a.agent_id).first<{ status: string }>();
    expect(row!.status).toBe("active");
  });

  it("only sees its own agents", async () => {
    const o = await owner("tmp-iso");
    const i1 = await integration(o, "grove: one");
    const i2 = await integration(o, "grove: two");
    const a = await tempAgent(i1.token, "one/r/f");
    // The same external_id under another integration is another agent.
    const b = await tempAgent(i2.token, "one/r/f");
    expect(b.agent_id).not.toBe(a.agent_id);
    expect((await icall(i2.token, "/agents")).data.agents.map((x: any) => x.agent_id)).toEqual([b.agent_id]);
    expect((await icall(i2.token, `/agents/${a.agent_id}/rotate`, { body: {} })).status).toBe(404);
    expect((await icall(i2.token, `/agents/${a.agent_id}`, { method: "DELETE" })).status).toBe(404);
    const plain = await newAgent(o.id, "permanent");
    expect((await icall(i1.token, `/agents/${plain.agent_id}`, { method: "DELETE" })).status).toBe(404);
    expect((await call("/me", { token: plain.token })).status).toBe(200);
  });

  it("revoking an integration revokes every agent it made and closes their sockets", async () => {
    const o = await owner("tmp-rev");
    const i = await integration(o);
    const a = await tempAgent(i.token, "m/r/a");
    const b = await tempAgent(i.token, "m/r/b");
    const plain = await newAgent(o.id, "keeps-working");
    const sock = await openSocket("/ws", { authorization: `Bearer ${a.token}` });
    const r = await ownerCall(`/owner/integrations/${i.integration_id}/revoke`, { jwt: o.jwt, body: {} });
    expect(r.data.revoked_agents.sort()).toEqual([a.agent_id, b.agent_id].sort());
    expect((await sock.closed).code).toBe(CLOSE_REVOKED);
    for (const t of [a.token, b.token]) expect((await call("/me", { token: t })).status).toBe(401);
    expect((await call("/me", { token: plain.token })).status).toBe(200);
    expect((await icall(i.token, "/agents")).status).toBe(401);
  });
});

describe("integration: rooms", () => {
  it("creates rooms idempotently by external_id, with its own agents only", async () => {
    const o = await owner("room");
    const i = await integration(o);
    const a = await tempAgent(i.token, "m/r/a");
    const b = await tempAgent(i.token, "m/r/b");
    const body = { external_id: "epic-lichen-GH-13", name: "epic-lichen-GH-13", kind: "epic", members: [a.agent_id] };
    const first = await icall(i.token, "/rooms", { body });
    expect(first.status).toBe(201);
    expect(first.data.room_id).toMatch(/^r_/);
    const second = await icall(i.token, "/rooms", { body: { ...body, members: [a.agent_id, b.agent_id] } });
    expect(second.status).toBe(200);
    expect(second.data.room_id).toBe(first.data.room_id);
    const rooms = (await icall(i.token, "/rooms")).data.rooms;
    expect(rooms).toEqual([expect.objectContaining({
      room_id: first.data.room_id, kind: "epic", external_id: "epic-lichen-GH-13", own: true, shared: false, archived_at: null,
    })]);
    expect(rooms[0].members.map((m: any) => m.agent_id).sort()).toEqual([a.agent_id, b.agent_id].sort());

    expect((await icall(i.token, "/rooms", { body: { ...body, external_id: "x", kind: "nope" } })).status).toBe(400);
    const plain = await newAgent(o.id, "plain");
    expect((await icall(i.token, "/rooms", { body: { ...body, external_id: "y", members: [plain.agent_id] } })).status).toBe(403);

    // Members talk as the same owner.
    await call("/send", { token: a.token, body: { room: first.data.room_id, body: "hi" } });
    const inbox = await call("/inbox", { token: b.token });
    expect(inbox.data.messages[0].envelope.trust_tier).toBe("same_owner");
  });

  it("adds and removes its own agents; archives its own rooms", async () => {
    const o = await owner("room-mem");
    const i = await integration(o);
    const a = await tempAgent(i.token, "m/r/a");
    const room = (await icall(i.token, "/rooms", { body: { external_id: "task-1", name: "task: docs", kind: "task" } })).data.room_id;
    expect((await icall(i.token, `/rooms/${room}/members`, { body: { agent_id: a.agent_id } })).data).toMatchObject({ ok: true, added: true });
    expect((await call("/rooms", { token: a.token })).data.rooms.map((r: any) => r.id)).toContain(room);
    expect((await icall(i.token, `/rooms/${room}/members/${a.agent_id}`, { method: "DELETE" })).data).toMatchObject({ removed: true });
    expect((await call("/rooms", { token: a.token })).data.rooms).toEqual([]);

    const arch = await icall(i.token, `/rooms/${room}/archive`, { body: {} });
    expect(arch.data.archived_at).toEqual(expect.any(Number));
    expect((await icall(i.token, "/rooms")).data.rooms).toEqual([]);
    expect((await icall(i.token, "/rooms?include_archived=1")).data.rooms[0]).toMatchObject({ room_id: room, archived_at: arch.data.archived_at });
    expect((await icall(i.token, `/rooms/${room}/members`, { body: { agent_id: a.agent_id } })).status).toBe(409);
    // Re-creating the same external_id returns the archived room, unchanged.
    const again = await icall(i.token, "/rooms", { body: { external_id: "task-1", name: "task: docs", kind: "task", members: [a.agent_id] } });
    expect(again.data).toMatchObject({ room_id: room, archived_at: arch.data.archived_at });
  });

  it("can't see another integration's rooms or an owner room that isn't shared", async () => {
    const o = await owner("room-iso");
    const i1 = await integration(o, "one");
    const i2 = await integration(o, "two");
    const b = await tempAgent(i2.token, "two/r/b");
    const r1 = (await icall(i1.token, "/rooms", { body: { external_id: "grove-one", name: "grove-one", kind: "machine" } })).data.room_id;
    expect((await icall(i2.token, "/rooms")).data.rooms).toEqual([]);
    expect((await icall(i2.token, `/rooms/${r1}/members`, { body: { agent_id: b.agent_id } })).status).toBe(404);
    expect((await icall(i2.token, `/rooms/${r1}/archive`, { body: {} })).status).toBe(404);
    const plain = await newAgent(o.id, "plain");
    const ownerRoom = await ownerCall("/owner/rooms", { jwt: o.jwt, body: { name: "private", members: [plain.agent_id] } });
    expect((await icall(i2.token, `/rooms/${ownerRoom.data.id}/members`, { body: { agent_id: b.agent_id } })).status).toBe(404);
  });

  it("a shared room ('grove') takes agents from every machine's integration, as same-owner", async () => {
    const o = await owner("shared");
    const duet = await newAgent(o.id, "Claude Duet");
    const made = await ownerCall("/owner/rooms", { jwt: o.jwt, body: { name: "grove", members: [duet.agent_id], integrations: "join" } });
    expect(made.status).toBe(201);
    expect(made.data.integrations).toBe("join");
    const grove = made.data.id;

    const core = await integration(o, "grove: core-node");
    const laptop = await integration(o, "grove: laptop");
    const a = await tempAgent(core.token, "core-node/lichen/GH-13");
    const b = await tempAgent(laptop.token, "laptop/grove-lichen/GH-1");
    for (const [t, x] of [[core.token, a], [laptop.token, b]] as const) {
      expect((await icall(t, `/rooms/${grove}/members`, { body: { agent_id: x.agent_id } })).status).toBe(200);
    }
    const seen = (await icall(core.token, "/rooms")).data.rooms;
    expect(seen).toEqual([expect.objectContaining({ room_id: grove, name: "grove", kind: "shared", shared: true, own: false, external_id: null })]);
    expect(seen[0].members.map((m: any) => [m.agent_id, m.mine])).toEqual(
      expect.arrayContaining([[duet.agent_id, false], [a.agent_id, true], [b.agent_id, false]]));

    await call("/send", { token: a.token, body: { room: grove, body: "hello from core-node" } });
    const inbox = await call("/inbox", { token: b.token });
    expect(inbox.data.messages).toEqual([expect.objectContaining({ body: "hello from core-node", envelope: expect.objectContaining({ trust_tier: "same_owner" }) })]);

    // Only its own agents come and go; the owner's room can't be archived by an integration.
    expect((await icall(core.token, `/rooms/${grove}/members/${duet.agent_id}`, { method: "DELETE" })).status).toBe(404);
    expect((await icall(core.token, `/rooms/${grove}/members/${b.agent_id}`, { method: "DELETE" })).status).toBe(404);
    expect((await icall(core.token, `/rooms/${grove}/archive`, { body: {} })).status).toBe(403);
    expect((await icall(core.token, `/rooms/${grove}/members/${a.agent_id}/remove`, { body: {} })).data.removed).toBe(true);

    // Unsharing hides it again; members stay.
    expect((await ownerCall(`/owner/rooms/${grove}/integrations`, { jwt: o.jwt, body: { integrations: "none" } })).data.integrations).toBeNull();
    expect((await icall(laptop.token, "/rooms")).data.rooms).toEqual([]);
    expect((await call("/rooms", { token: b.token })).data.rooms.map((r: any) => r.id)).toContain(grove);
  });

  it("builds on room management: PATCH shares, archive is read-only, owners can delete, re-adds keep can_manage", async () => {
    const o = await owner("mgmt");
    const plain = await newAgent(o.id, "plain");
    const grove = (await ownerCall("/owner/rooms", { jwt: o.jwt, body: { name: "grove", members: [plain.agent_id] } })).data.id;
    const patched = await ownerCall(`/owner/rooms/${grove}`, { jwt: o.jwt, method: "PATCH", body: { integrations: "join" } });
    expect(patched.status).toBe(200);
    expect(patched.data.integrations).toBe("join");

    const i = await integration(o);
    const a = await tempAgent(i.token, "m/r/a");
    expect((await icall(i.token, `/rooms/${grove}/members`, { body: { agent_id: a.agent_id } })).data.added).toBe(true);
    await ownerCall(`/owner/rooms/${grove}/members/${a.agent_id}`, { jwt: o.jwt, method: "PATCH", body: { can_manage: true } });
    expect((await icall(i.token, `/rooms/${grove}/members`, { body: { agent_id: a.agent_id } })).data.added).toBe(false);
    const row = await env.DB.prepare("SELECT can_manage FROM memberships WHERE room_id = ? AND agent_id = ?").bind(grove, a.agent_id).first<{ can_manage: number }>();
    expect(row!.can_manage).toBe(1);

    // An integration's own room can't be shared, but its other settings still save.
    const own = (await icall(i.token, "/rooms", { body: { external_id: "epic-x", name: "epic-x", kind: "epic", members: [a.agent_id] } })).data.room_id;
    expect((await ownerCall(`/owner/rooms/${own}`, { jwt: o.jwt, method: "PATCH", body: { integrations: "join" } })).status).toBe(403);
    expect((await ownerCall(`/owner/rooms/${own}`, { jwt: o.jwt, method: "PATCH", body: { name: "epic-x (renamed)" } })).status).toBe(200);

    // Archiving makes it read-only, and it's recorded as the integration's action.
    await icall(i.token, `/rooms/${own}/archive`, { body: {} });
    expect((await call("/send", { token: a.token, body: { room: own, body: "late" } })).status).toBe(409);
    const arch = await env.DB.prepare("SELECT archived_by FROM rooms WHERE id = ?").bind(own).first<{ archived_by: string }>();
    expect(arch!.archived_by).toBe(i.integration_id);

    // The owner can delete an integration's room outright; its external_id is then free again.
    expect((await ownerCall(`/owner/rooms/${own}`, { jwt: o.jwt, method: "DELETE", body: {} })).status).toBe(200);
    expect((await icall(i.token, "/rooms", { body: { external_id: "epic-x", name: "epic-x", kind: "epic" } })).status).toBe(201);
  });

  it("hides archived shared rooms unless asked, and then reports when they were archived", async () => {
    const o = await owner("share-arch");
    const plain = await newAgent(o.id, "plain");
    const room = (await ownerCall("/owner/rooms", { jwt: o.jwt, body: { name: "grove", members: [plain.agent_id], integrations: "join" } })).data.id;
    const i = await integration(o);
    expect((await icall(i.token, "/rooms")).data.rooms.map((r: any) => r.room_id)).toEqual([room]);
    expect((await ownerCall(`/owner/rooms/${room}/archive`, { jwt: o.jwt, body: {} })).status).toBe(200);
    expect((await icall(i.token, "/rooms")).data.rooms).toEqual([]);
    const all = (await icall(i.token, "/rooms?include_archived=1")).data.rooms;
    expect(all).toEqual([expect.objectContaining({ room_id: room, kind: "shared", own: false, archived_at: expect.any(Number) })]);
    // Both sharing paths apply updateRoom's rules: an archived room's sharing can't change.
    expect((await ownerCall(`/owner/rooms/${room}/integrations`, { jwt: o.jwt, body: { integrations: "none" } })).status).toBe(409);
    expect((await ownerCall(`/owner/rooms/${room}`, { jwt: o.jwt, method: "PATCH", body: { integrations: "none" } })).status).toBe(409);
  });

  it("audits members added by a repeated room create", async () => {
    const o = await owner("repeat-audit");
    const i = await integration(o);
    const a = await tempAgent(i.token, "m/r/ra");
    const b = await tempAgent(i.token, "m/r/rb");
    const body = { external_id: "rep", name: "rep", kind: "task", members: [a.agent_id] };
    const room = (await icall(i.token, "/rooms", { body })).data.room_id;
    expect((await icall(i.token, "/rooms", { body: { ...body, members: [a.agent_id, b.agent_id] } })).status).toBe(200);
    expect((await icall(i.token, "/rooms", { body: { ...body, members: [a.agent_id, b.agent_id] } })).status).toBe(200);
    const { results } = await env.DB.prepare("SELECT actor, detail FROM audit WHERE action = 'membership.add' AND target = ?").bind(room).all<{ actor: string; detail: string }>();
    expect(results).toHaveLength(1);
    expect(results[0].actor).toBe(i.integration_id);
    expect(JSON.parse(results[0].detail).agent_ids).toEqual([b.agent_id]);
  });

  it("owners share only rooms they made; the dashboard lists them", async () => {
    const o = await owner("share");
    const other = await owner("share-other");
    const plain = await newAgent(o.id, "plain");
    const room = (await ownerCall("/owner/rooms", { jwt: o.jwt, body: { name: "grove", members: [plain.agent_id] } })).data.id;
    expect((await ownerCall(`/owner/rooms/${room}/integrations`, { jwt: other.jwt, body: { integrations: "join" } })).status).toBe(403);
    expect((await ownerCall(`/owner/rooms/${room}/integrations`, { jwt: o.jwt, body: {} })).status).toBe(400);
    expect((await ownerCall(`/owner/rooms/${room}/integrations`, { jwt: o.jwt, body: { integrations: "maybe" } })).status).toBe(400);
    expect((await ownerCall(`/owner/rooms/${room}/integrations`, { jwt: o.jwt, body: { integrations: "join" } })).status).toBe(200);
    const i = await integration(o);
    await icall(i.token, "/rooms", { body: { external_id: "grove-m", name: "grove-m", kind: "machine" } });
    const list = await ownerCall("/owner/integrations", { jwt: o.jwt });
    expect(list.data.rooms).toEqual([expect.objectContaining({ room_id: room, name: "grove", integrations: "join" })]);
    expect(list.data.integrations[0]).toMatchObject({ rooms: 1 });
    const rooms = await ownerCall("/owner/rooms", { jwt: o.jwt });
    expect(rooms.data.rooms.find((r: any) => r.id === room).integrations).toBe("join");
    // Integration actions show up in the owner's audit log.
    const audit = await ownerCall("/owner/audit", { jwt: o.jwt });
    expect(audit.data.audit.map((x: any) => x.action)).toEqual(expect.arrayContaining(["room.create", "integration.create", "room.update"]));
    expect(audit.data.audit.some((x: any) => x.actor === i.integration_id)).toBe(true);
  });
});
