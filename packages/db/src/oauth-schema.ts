// Generated from Better Auth 1.7.3 plugin schemas.
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";

const ts = <N extends string>(n: N) => integer(n, { mode: "timestamp_ms" });
const bool = <N extends string>(n: N) => integer(n, { mode: "boolean" });
const json = <N extends string>(n: N) => text(n, { mode: "json" });
const tokenColumns = () => ({
  id: text("id").primaryKey(),
  token: text("token").notNull().unique(),
  clientId: text("client_id").notNull(),
  sessionId: text("session_id"),
  referenceId: text("reference_id"),
  authorizationCodeId: text("authorization_code_id"),
  resources: json("resources"),
  requestedUserInfoClaims: json("requested_user_info_claims"),
  expiresAt: ts("expires_at").notNull(),
  createdAt: ts("created_at").notNull(),
  revoked: ts("revoked"),
  confirmation: json("confirmation"),
  scopes: json("scopes").notNull(),
});

export const oauthClient = sqliteTable("oauth_client", {
  id: text("id").primaryKey(), clientId: text("client_id").notNull().unique(),
  clientSecret: text("client_secret"), clientDiscoveryId: text("client_discovery_id"),
  disabled: bool("disabled"), skipConsent: bool("skip_consent"), enableEndSession: bool("enable_end_session"),
  subjectType: text("subject_type"), scopes: json("scopes"), clientCredentialsScopes: json("client_credentials_scopes"),
  userId: text("user_id"), createdAt: ts("created_at"), updatedAt: ts("updated_at"),
  name: text("name"), uri: text("uri"), icon: text("icon"), contacts: json("contacts"),
  tos: text("tos"), policy: text("policy"), softwareId: text("software_id"),
  softwareVersion: text("software_version"), softwareStatement: text("software_statement"),
  redirectUris: json("redirect_uris").notNull(), postLogoutRedirectUris: json("post_logout_redirect_uris"),
  backchannelLogoutUri: text("backchannel_logout_uri"), backchannelLogoutSessionRequired: bool("backchannel_logout_session_required"),
  tokenEndpointAuthMethod: text("token_endpoint_auth_method"), applicationType: text("application_type"),
  jwks: text("jwks"), jwksUri: text("jwks_uri"), grantTypes: json("grant_types"), responseTypes: json("response_types"),
  requirePKCE: bool("require_p_k_c_e"), dpopBoundAccessTokens: bool("dpop_bound_access_tokens"),
  referenceId: text("reference_id"), metadata: json("metadata"),
});
export const oauthResource = sqliteTable("oauth_resource", {
  id: text("id").primaryKey(), identifier: text("identifier").notNull().unique(), name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"), refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"), signingKeyId: text("signing_key_id"),
  allowedScopes: json("allowed_scopes"), customClaims: json("custom_claims"),
  dpopBoundAccessTokensRequired: bool("dpop_bound_access_tokens_required"), disabled: bool("disabled"),
  createdAt: ts("created_at"), updatedAt: ts("updated_at"), policyVersion: integer("policy_version"), metadata: json("metadata"),
});
export const oauthClientResource = sqliteTable("oauth_client_resource", {
  id: text("id").primaryKey(), clientId: text("client_id").notNull(), resourceId: text("resource_id").notNull(),
  metadata: json("metadata"), createdAt: ts("created_at"),
});
export const oauthRefreshToken = sqliteTable("oauth_refresh_token", {
  ...tokenColumns(),
  userId: text("user_id").notNull(),
  rotatedAt: ts("rotated_at"),
  rotationReplayResponse: text("rotation_replay_response"),
  rotationReplayExpiresAt: ts("rotation_replay_expires_at"),
  authTime: ts("auth_time"),
});
export const oauthAccessToken = sqliteTable("oauth_access_token", {
  ...tokenColumns(),
  userId: text("user_id"),
  refreshId: text("refresh_id"),
});
export const oauthConsent = sqliteTable("oauth_consent", {
  id: text("id").primaryKey(), clientId: text("client_id").notNull(), userId: text("user_id"),
  referenceId: text("reference_id"), resources: json("resources"), requestedUserInfoClaims: json("requested_user_info_claims"),
  scopes: json("scopes").notNull(), createdAt: ts("created_at").notNull(), updatedAt: ts("updated_at").notNull(),
});
export const oauthClientAssertion = sqliteTable("oauth_client_assertion", {
  id: text("id").primaryKey(), expiresAt: ts("expires_at").notNull(),
});
export const jwks = sqliteTable("jwks", {
  id: text("id").primaryKey(), publicKey: text("public_key").notNull(), privateKey: text("private_key").notNull(),
  createdAt: ts("created_at").notNull(), expiresAt: ts("expires_at"), alg: text("alg"), crv: text("crv"),
});
export const oauthSchema = {
  oauthClient, oauthResource, oauthClientResource, oauthRefreshToken,
  oauthAccessToken, oauthConsent, oauthClientAssertion, jwks,
};
