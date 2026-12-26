import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { connectLogService, createLog, createLogIdentity } from "@chronolog/peer-session/log-service";
import { applyPlanToAccount } from "../src/billing/entitlements";
import { deleteAccountWithChecks } from "../src/accounts/data";
import { checkSubdomainAvailability } from "../src/subdomains";
import { NAME_HOLD_MS } from "../src/released-names";
import { createTeam, removeTeamMember, transferPageToTeam } from "../src/teams";
import { BASE, create, dashboard, ownerHeaders, req, type Handle } from "./helpers";

afterEach(() => { vi.restoreAllMocks(); });

const owned = async (name: string) => {
  const h = await create({ name });
  await applyPlanToAccount(env, h.account!, "team");
  return h;
};
/** The status of the owner choosing `subdomain` for their page (empty: giving its name up). */
const choose = async (h: Handle, subdomain: string, options: Record<string, unknown> = {}) => {
  const res = await dashboard(h, `/dashboard/t/${h.id}/subdomain`, { method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ subdomain, ...options }) });
  const body = await res.json() as { error?: { message?: string } };
  return res.status === 200 ? 200 : `${res.status} ${body.error?.message}`;
};
const free = async (h: Handle, name: string) => (await checkSubdomainAvailability(env, h.account!, name)).available;
const refused = (name: string) => `409 The subdomain "${name}" isn't available. Choose another name.`;
const aYearAgo = (name: string) => env.ACCOUNTS.prepare("UPDATE released_names SET released_at = ? WHERE name = ?").bind(Date.now() - NAME_HOLD_MS - 1, name).run();

describe("a page address that was given up", () => {
  it("goes back to the account that had it, and to another one a year later", async () => {
    const [ann, bea] = [await owned("Ann"), await owned("Bea")];
    expect(await choose(ann, "garden-club")).toBe(200);
    expect(await choose(ann, "")).toBe(200);
    expect([await free(ann, "garden-club"), await free(bea, "garden-club")]).toEqual([true, false]);
    expect(await choose(bea, "garden-club")).toBe(refused("garden-club"));
    // Not for a new page either, by an agent
    const made = await req("/api/agent/pages", { method: "POST", anonymous: true, headers: { Authorization: `Bearer ${bea.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "New", subdomain: "garden-club" }) });
    expect(made.status).toBe(409);
    await made.body?.cancel();
    expect(await choose(ann, "garden-club")).toBe(200);
    // Renamed: the old name is kept as well
    expect(await choose(ann, "garden-society")).toBe(200);
    expect(await choose(bea, "garden-club")).toBe(refused("garden-club"));
    await aYearAgo("garden-club");
    expect(await free(bea, "garden-club")).toBe(true);
    expect(await choose(bea, "garden-club")).toBe(200);
    expect(await choose(ann, "garden-club")).toBe(refused("garden-club"));
  });

  it("is kept when its page or its account is deleted, and so is the page's own ID", async () => {
    const [ann, bea] = [await owned("Ann"), await owned("Bea")];
    expect(await choose(ann, "short-lived")).toBe(200);
    const gone = await dashboard(ann, `/dashboard/t/${ann.id}/delete`, { method: "POST", body: new URLSearchParams({ confirm: ann.id }) });
    expect(gone.status).toBeLessThan(400);
    await gone.body?.cancel();
    expect(await env.ACCOUNTS.prepare("SELECT 1 FROM tendrils WHERE id = ?").bind(ann.id).first()).toBeNull();
    for (const name of ["short-lived", ann.id]) expect(await choose(bea, name)).toBe(refused(name));
    expect(await free(ann, "short-lived")).toBe(true);

    const cat = await owned("Cat");
    expect(await choose(cat, "whole-account")).toBe(200);
    await env.ACCOUNTS.prepare("DELETE FROM subscriptions WHERE account_id = ?").bind(cat.account!).run();
    await deleteAccountWithChecks(env, cat.account!, "DELETE");
    expect(await choose(bea, "whole-account")).toBe(refused("whole-account"));
    // Nor is it shown as free to an agent nobody has claimed yet
    expect((await checkSubdomainAvailability(env, null, "whole-account")).available).toBe(false);
  });

  it("is chosen by any administrator of the page's team, and stays with the page when they leave", async () => {
    const [ann, bea] = [await owned("Ann"), await owned("Bea")];
    const team = await createTeam(env, ann.account!, { slug: `names-${crypto.randomUUID().slice(0, 8)}` });
    await env.ACCOUNTS.prepare("INSERT INTO team_members(team_id,account_id,role,joined_at) VALUES(?,?,'admin',?)").bind(team.id, bea.account!, Date.now()).run();
    await transferPageToTeam(env, ann.account!, ann.id, team.slug);
    // Any administrator of the team names its page, also over the name another one chose
    const name = async (h: Handle, subdomain: string) => {
      const res = await dashboard(h, "/dashboard/domains/subdomains", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ tendril_id: ann.id, subdomain }) });
      return { status: res.status, body: await res.json() };
    };
    const shown = async () => (await env.ACCOUNTS.prepare("SELECT subdomain, account_id FROM page_subdomains WHERE tendril_id = ?").bind(ann.id).first());
    expect(await name(bea, "team-board")).toMatchObject({ status: 200, body: { id: ann.id, subdomain: "team-board" } });
    expect(await name(ann, "team-minutes")).toMatchObject({ status: 200, body: { subdomain: "team-minutes" } });
    expect(await shown()).toEqual({ subdomain: "team-minutes", account_id: ann.account });
    expect(await name(bea, "team-notes")).toMatchObject({ status: 200, body: { subdomain: "team-notes" } });
    expect(await shown()).toEqual({ subdomain: "team-notes", account_id: bea.account });
    // Bea leaves: the name does not go along to a page of Bea's own
    await removeTeamMember(env, ann.account!, team.slug, bea.account!);
    expect(await choose(bea, "team-notes", { reassign: true })).toBe(refused("team-notes"));
    // Nor does the page lose it with Bea's account
    await env.ACCOUNTS.prepare("DELETE FROM subscriptions WHERE account_id = ?").bind(bea.account!).run();
    await deleteAccountWithChecks(env, bea.account!, "DELETE");
    expect(await choose(ann, "team-notes")).toBe(200);
  });

  it("is kept for a custom domain once it was verified", async () => {
    const [ann, bea] = [await owned("Ann"), await owned("Bea")];
    const domains = async (h: Handle, path: string, body: Record<string, unknown>) => {
      const res = await dashboard(h, `/dashboard/domains${path}`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as { verification_txt_value?: string; error?: { message?: string } } };
    };
    const hostname = "app.garden.test", connect = (h: Handle) => domains(h, "", { tendril_id: h.id, hostname });
    // Typed in and never proved: nobody is kept from it
    expect((await connect(ann)).status).toBe(201);
    expect((await domains(ann, "/delete", { hostname })).status).toBe(200);
    const added = await connect(bea);
    expect(added.status).toBe(201);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ Answer: [{ type: 16, data: `"${added.body.verification_txt_value}"` }] }));
    expect((await domains(bea, "/verify", { hostname })).body).toMatchObject({ status: "active" });
    vi.restoreAllMocks();
    expect((await domains(bea, "/delete", { hostname })).status).toBe(200);
    const other = await connect(ann);
    expect([other.status, other.body.error?.message]).toEqual([409, "That domain isn't available."]);
    expect((await connect(bea)).status).toBe(201);
  });
});

describe("the service worker of a page address", () => {
  const script = (url: string, headers: Record<string, string> = {}) => req(url, { anonymous: true, headers: { "Service-Worker": "script", ...headers } });

  it("is the host's own: no other script is served as one", async () => {
    const h = await owned("Workers");
    expect(await choose(h, "worker-page")).toBe(200);
    const id = `https://${h.id}.tendriller.site`, named = "https://worker-page.tendriller.site", keyed = new URL(h.page_url).pathname;
    for (const url of [`${id}/_tendril/sw.js`, `${named}/_tendril/sw.js`, `${id}${keyed}_tendril/sw.js`]) {
      const own = await script(url);
      expect([own.status, own.headers.get("Service-Worker-Allowed")], url).toEqual([200, new URL(url).pathname.replace("_tendril/sw.js", "")]);
      await own.body?.cancel();
    }
    // A page's file at any path, a branch's, a pinned one, and one that only looks like the host's
    for (const url of [`${id}/sw.js`, `${named}/sw.mjs?v=2`, `${named}/_tendril/tunnel-sw.js`, `${named}/app/_tendril/sw.js`, `${id}${keyed}sw.js`, `${named}/~draft/sw.js`, `${named}/_publications/1/sw.js`]) {
      const res = await script(url, { "If-None-Match": '"0"' });
      expect([res.status, res.headers.get("Cache-Control"), (await res.json() as { error: { code: string } }).error.code], url).toEqual([403, "no-store", "service_worker_refused"]);
    }
  });

  it("gets no sign-in for a device from another origin, or from none", async () => {
    const h = await owned("Devices");
    const base = `${h.page_url}_tendril/log`, own = new URL(h.page_url).origin, { Cookie } = ownerHeaders(h.page_url);
    await createLog(connectLogService(base, { fetch: (input, init) => req(String(input), init) }), { creator: createLogIdentity(), creatorAccountId: h.account! });
    const deviceHex = createLogIdentity().publicKeyHex;
    const attest = async (origin: string | null) => {
      const res = await req(`${base}/attest`, { method: "POST", anonymous: true, body: JSON.stringify({ deviceHex }),
        headers: { "Content-Type": "application/json", ...(Cookie ? { Cookie } : {}), ...(origin === null ? {} : { Origin: origin }) } });
      const { error } = await res.json() as { error?: { code: string } };
      return error?.code ?? res.status;
    };
    const other = await owned("Elsewhere");
    expect(await attest(own)).toBe(200);
    for (const origin of [new URL(other.page_url).origin, BASE, "null", "", null]) expect(await attest(origin), String(origin)).toBe("bad_origin");
  });
});
