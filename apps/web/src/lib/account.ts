import { sql } from "drizzle-orm";
import type { AccountSummary, SessionUser } from "@agfs/contracts";
import { getBindings } from "./bindings";
import { evaluateStorageWrite, parsePaidPlanEmails, resolveStoragePlanForEmail, STORAGE_PLANS } from "./browser-helpers";
import { db } from "./db";
import { storageUsageSql } from "./sql-helpers";

export type AccountUser = Pick<SessionUser, "id" | "email">;

async function storagePlan(user: AccountUser) {
  const plan = resolveStoragePlanForEmail(user.email, parsePaidPlanEmails(getBindings().PAID_PLAN_EMAILS));
  if (!user.id.startsWith("ws_")) return plan;
  const workspace = await (await import("./platform-db")).first(sql`SELECT storage_limit FROM workspaces WHERE id=${user.id}`);
  return { ...plan, storageLimitBytes: Math.min(plan.storageLimitBytes, workspace?.storage_limit ?? 0) };
}

export async function getCommittedStorageBytes(ownerId: string) {
  return Number((await db.run(sql`SELECT ${storageUsageSql(ownerId)} AS bytes`)).results[0]?.bytes ?? 0);
}

export async function getAccountSummaryForUser(user: AccountUser): Promise<AccountSummary> {
  const [plan, storageUsedBytes] = await Promise.all([storagePlan(user), getCommittedStorageBytes(user.id)]);
  return {
    planId: plan.id, planName: plan.name, storageUsedBytes, storageLimitBytes: plan.storageLimitBytes,
    storageRemainingBytes: Math.max(plan.storageLimitBytes - storageUsedBytes, 0),
    isOverLimit: storageUsedBytes > plan.storageLimitBytes, paidPlanComingSoon: STORAGE_PLANS.paid.comingSoon,
  };
}

export async function getStorageWriteDecisionForUser(input: { user: AccountUser; existingFileSizeBytes?: number | null; incomingSizeBytes: number }) {
  const [plan, usedBytes] = await Promise.all([storagePlan(input.user), getCommittedStorageBytes(input.user.id)]);
  return evaluateStorageWrite({ plan, usedBytes, existingFileSizeBytes: 0, incomingSizeBytes: input.incomingSizeBytes });
}
