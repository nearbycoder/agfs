import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

const nowMs = sql`(unixepoch() * 1000)`;
const ts = <N extends string>(name: N) => integer(name, { mode: "timestamp_ms" });
const tsNow = <N extends string>(name: N) => ts(name).notNull().default(nowMs);
const bool = <N extends string>(name: N) => integer(name, { mode: "boolean" });
const ownerRef = () => text("owner_id").notNull().references(() => users.id, { onDelete: "cascade" });
const userRef = () => text("user_id").notNull().references(() => users.id, { onDelete: "cascade" });

export const users = sqliteTable("user", {
  id: text("id").primaryKey(), name: text("name"), email: text("email").notNull().unique(),
  emailVerified: bool("email_verified").notNull().default(false), image: text("image"),
  createdAt: tsNow("created_at"), updatedAt: tsNow("updated_at"),
});
export const sessions = sqliteTable("session", {
  id: text("id").primaryKey(), expiresAt: ts("expires_at").notNull(), token: text("token").notNull().unique(),
  createdAt: ts("created_at").notNull(), updatedAt: ts("updated_at").notNull(),
  ipAddress: text("ip_address"), userAgent: text("user_agent"), userId: userRef(),
});
export const accounts = sqliteTable("account", {
  id: text("id").primaryKey(), accountId: text("account_id").notNull(), providerId: text("provider_id").notNull(),
  userId: userRef(), accessToken: text("access_token"), refreshToken: text("refresh_token"), idToken: text("id_token"),
  accessTokenExpiresAt: ts("access_token_expires_at"), refreshTokenExpiresAt: ts("refresh_token_expires_at"),
  scope: text("scope"), password: text("password"), createdAt: ts("created_at").notNull(), updatedAt: ts("updated_at").notNull(),
}, (t) => ({ providerAccountIdx: uniqueIndex("account_provider_account_idx").on(t.providerId, t.accountId) }));

export const verifications = sqliteTable("verification", {
  id: text("id").primaryKey(), identifier: text("identifier").notNull(), value: text("value").notNull(),
  expiresAt: ts("expires_at").notNull(), createdAt: ts("created_at").default(nowMs), updatedAt: ts("updated_at").default(nowMs),
});
export const entries = sqliteTable("entries", {
  id: text("id").primaryKey(), ownerId: ownerRef(), parentPath: text("parent_path"), path: text("path").notNull(),
  name: text("name").notNull(), kind: text("kind", { enum: ["file", "folder"] }).notNull(),
  size: integer("size"), contentType: text("content_type"), etag: text("etag"),
  r2Key: text("r2_key"), versionId: text("version_id"), tokenId: text("token_id"),
  createdAt: tsNow("created_at"), updatedAt: tsNow("updated_at"),
}, (t) => ({
  ownerPathUnique: uniqueIndex("entries_owner_path_idx").on(t.ownerId, t.path),
  parentPathIdx: index("entries_owner_parent_path_idx").on(t.ownerId, t.parentPath),
}));
export const uploads = sqliteTable("uploads", {
  id: text("id").primaryKey(), ownerId: ownerRef(), path: text("path").notNull(), contentType: text("content_type").notNull(),
  size: integer("size").notNull(), objectKey: text("object_key").notNull(), uploadTokenHash: text("upload_token_hash").notNull(),
  tokenId: text("token_id"), conditionMode: text("condition_mode").notNull().default("any"), expectedEtag: text("expected_etag"),
  multipartId: text("multipart_id"), fingerprint: text("fingerprint"),
  status: text("status", { enum: ["pending", "completing", "committed", "expired"] }).notNull().default("pending"),
  createdAt: tsNow("created_at"), expiresAt: ts("expires_at").notNull(), committedAt: ts("committed_at"),
});
export const apiTokens = sqliteTable("api_tokens", {
  id: text("id").primaryKey(), ownerId: ownerRef(), issuedBy: text("issued_by"),
  paused: bool("paused").notNull().default(false),
  storageLimit: integer("storage_limit"), uploadLimit: integer("upload_limit"), operationLimit: integer("operation_limit"),
  pathPrefix: text("path_prefix").notNull().default("/"),
  permissions: text("permissions").notNull().default('["read","write","delete","share","manage"]'),
  label: text("label").notNull(), prefix: text("prefix").notNull(), tokenHash: text("token_hash").notNull(),
  createdAt: tsNow("created_at"), expiresAt: ts("expires_at"), lastUsedAt: ts("last_used_at"), revokedAt: ts("revoked_at"),
}, (t) => ({
  tokenHashIdx: uniqueIndex("api_tokens_hash_idx").on(t.tokenHash),
  ownerIdx: index("api_tokens_owner_idx").on(t.ownerId),
}));
export const deviceCodes = sqliteTable("device_codes", {
  deviceCode: text("device_code").primaryKey(), userCode: text("user_code").notNull().unique(),
  ownerId: text("owner_id").references(() => users.id, { onDelete: "cascade" }), label: text("label"),
  apiTokenId: text("api_token_id").references(() => apiTokens.id, { onDelete: "set null" }),
  accessTokenPlaintext: text("access_token_plaintext"), intervalSeconds: integer("interval_seconds").notNull().default(5),
  approvedAt: ts("approved_at"), consumedAt: ts("consumed_at"), expiresAt: ts("expires_at").notNull(), createdAt: tsNow("created_at"),
});
export const shareLinks = sqliteTable("share_links", {
  id: text("id").primaryKey(), ownerId: ownerRef(),
  entryId: text("entry_id").notNull().references(() => entries.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(), prefix: text("prefix").notNull(),
  createdAt: tsNow("created_at"), expiresAt: ts("expires_at").notNull(), revokedAt: ts("revoked_at"),
});
export const shareLinkViews = sqliteTable("share_link_views", {
  id: text("id").primaryKey(),
  shareId: text("share_id").notNull().references(() => shareLinks.id, { onDelete: "cascade" }),
  viewedAt: tsNow("viewed_at"), ipAddress: text("ip_address"), userAgent: text("user_agent"),
});
export const entryAncestors = sqliteTable("entry_ancestors", {
  ownerId: text("owner_id").notNull(), ancestorPath: text("ancestor_path").notNull(), descendantPath: text("descendant_path").notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.ownerId, t.ancestorPath, t.descendantPath] }) }));
export const recovery = sqliteTable("recovery", {
  id: text("id").primaryKey(), ownerId: ownerRef(), groupId: text("group_id").notNull(),
  reason: text("reason", { enum: ["trash", "version"] }).notNull(), path: text("path").notNull(),
  kind: text("kind", { enum: ["file", "folder"] }).notNull(), size: integer("size"), contentType: text("content_type"),
  etag: text("etag"), r2Key: text("r2_key"), createdAt: ts("created_at").notNull(),
  retainedAt: ts("retained_at").notNull(), expiresAt: ts("expires_at").notNull(),
}, (t) => ({ owner: index("recovery_owner_idx").on(t.ownerId, t.retainedAt), expiry: index("recovery_expiry_idx").on(t.expiresAt) }));
export const activity = sqliteTable("activity", {
  id: text("id").primaryKey(), ownerId: ownerRef(), action: text("action").notNull(),
  path: text("path"), actor: text("actor").notNull(), tokenId: text("token_id"), createdAt: ts("created_at").notNull(),
}, (t) => ({ owner: index("activity_owner_idx").on(t.ownerId, t.createdAt, t.id) }));
export const uploadParts = sqliteTable("upload_parts", {
  uploadId: text("upload_id").notNull().references(() => uploads.id, { onDelete: "cascade" }),
  partNumber: integer("part_number").notNull(), digest: text("digest").notNull(),
  etag: text("etag").notNull(), size: integer("size").notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.uploadId, t.partNumber] }) }));
