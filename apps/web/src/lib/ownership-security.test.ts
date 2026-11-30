import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { serverFixture } from "./server-expansion-fixture.test-utils";
import type { RequestAuth } from "./authz";

const mocks = vi.hoisted(() => ({ database: null as any }));
vi.mock("./bindings", () => ({ requireResourceBindings: () => ({ DB: mocks.database }) }));
vi.mock("./account", () => ({ getAccountSummaryForUser: async () => ({ storageLimitBytes: 1_000_000 }) }));
import { acceptTransfer, proposeTransfer, updateMember } from "./workspaces";

let fx: ReturnType<typeof serverFixture>;
const owner: RequestAuth = {
  authSource: "session",
  user: { id: "ws_team", email: "alice@example.test", name: "Team" },
  actor: { id: "alice", email: "alice@example.test", name: "Alice" },
  workspaceId: "ws_team", workspaceRole: "owner",
};
const recipient: RequestAuth = { ...owner, actor: { id: "bob", email: "bob@example.test", name: "Bob" }, workspaceRole: "editor" };
const roles = () => fx.sqlite.prepare("SELECT user_id,role FROM workspace_members ORDER BY user_id").all();
const createdBy = () => fx.sqlite.prepare("SELECT created_by FROM workspaces").get()?.created_by;
const transfers = () => fx.sqlite.prepare("SELECT * FROM ownership_transfers").all();

beforeEach(() => {
  fx = serverFixture();
  fx.sqlite.exec(`INSERT INTO user(id,email) VALUES('ws_team','ws_team@example.test');
    INSERT INTO workspaces(id,name,created_by,created_at) VALUES('ws_team','Team','alice',1);
    INSERT INTO workspace_members VALUES('ws_team','alice','owner',1),('ws_team','bob','editor',1);`);
  fx.sqlite.prepare("INSERT INTO ownership_transfers VALUES('ws_team','alice','bob',?)").run(Date.now() + 86400000);
  mocks.database = fx.binding;
});
afterEach(() => fx.sqlite.close());

it("transfers ownership and both member roles together", async () => {
  await expect(acceptTransfer(recipient)).resolves.toEqual({ ok: true });
  expect(roles()).toEqual([{ user_id: "alice", role: "editor" }, { user_id: "bob", role: "owner" }]);
  expect(createdBy()).toBe("bob");
  expect(transfers()).toHaveLength(0);
});
it.each(["alice", "bob"])("does not partially transfer if %s membership disappears before the batch", async (id) => {
  fx.beforeBatch = () => { fx.sqlite.prepare("DELETE FROM workspace_members WHERE user_id=?").run(id); };
  await expect(acceptTransfer(recipient)).rejects.toMatchObject({ status: 409 });
  expect(createdBy()).toBe("alice");
  expect(roles()).toEqual(id === "bob" ? [{ user_id: "alice", role: "owner" }] : [{ user_id: "bob", role: "editor" }]);
});
it("removing a recipient permanently cancels their pending ownership offer", async () => {
  await updateMember(owner, "bob", null);
  fx.sqlite.exec("INSERT INTO workspace_members VALUES('ws_team','bob','editor',2)");
  await expect(acceptTransfer(recipient)).rejects.toMatchObject({ status: 404 });
  expect(createdBy()).toBe("alice");
});
it("a stale owner authorization cannot replace the current owner's offer", async () => {
  fx.sqlite.exec(`UPDATE workspaces SET created_by='bob';
    UPDATE workspace_members SET role=CASE user_id WHEN 'bob' THEN 'owner' ELSE 'editor' END; DELETE FROM ownership_transfers;
    INSERT INTO user(id,email) VALUES('carol','carol@example.test'); INSERT INTO workspace_members VALUES('ws_team','carol','editor',1);`);
  await expect(proposeTransfer(owner, "carol")).rejects.toMatchObject({ status: 400 });
  expect(transfers()).toHaveLength(0);
});
