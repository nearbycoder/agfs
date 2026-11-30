import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export class InputError extends Error {}

export const AGFS_TOKEN_PREFIX = "agfs";
export const AGFS_SHARE_PREFIX = "agfssh";
export const AGFS_UPLOAD_PREFIX = "agfsupl";

const prefixedSecret = (prefix: string) => `${prefix}_${randomBytes(24).toString("base64url")}`;
const TTL_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

export const now = (): Date => new Date();
export const createAgfsId = (prefix: string): string => `${prefix}_${randomBytes(12).toString("hex")}`;
export const hashSecret = (secret: string): string => createHash("sha256").update(secret).digest("hex");
export const secretPrefix = (secret: string): string => secret.slice(0, 12);
export const createApiTokenValue = (): string => prefixedSecret(AGFS_TOKEN_PREFIX);
export const createShareTokenValue = (): string => prefixedSecret(AGFS_SHARE_PREFIX);
export const createUploadTokenValue = (): string => prefixedSecret(AGFS_UPLOAD_PREFIX);
export const createDeviceCode = (): string => randomBytes(24).toString("base64url");
export const createUserCode = (): string => randomBytes(4).toString("hex").toUpperCase();
export const toIsoString = (value: number | Date | null | undefined): string | null => value == null ? null : new Date(value).toISOString();
export const buildObjectKey = (ownerId: string, entryId: string, versionId: string): string => `u/${ownerId}/f/${entryId}/${versionId}`;

export function normalizeAgfsPath(input: string): string {
  if (!input) throw new InputError("Path is required");
  const pieces = `/${input}`.replace(/\/+/g, "/").split("/").map((p) => p.trim()).filter(Boolean);
  if (pieces.some((p) => p === "." || p === "..")) throw new InputError("Relative path segments are not allowed");
  if (pieces.some((p) => /[\\\u0000-\u001F\u007F]/.test(p))) throw new InputError("Path contains unsupported characters");
  const result = `/${pieces.join("/")}`;
  return result === "//" ? "/" : result;
}

export function getParentPath(path: string): string | null {
  const normalized = normalizeAgfsPath(path);
  if (normalized === "/") return null;
  const lastSlash = normalized.lastIndexOf("/");
  return lastSlash <= 0 ? "/" : normalized.slice(0, lastSlash);
}

export function getBaseName(path: string): string {
  const normalized = normalizeAgfsPath(path);
  return normalized === "/" ? "/" : normalized.split("/").filter(Boolean).at(-1) ?? "/";
}

export function parseTtl(input: string, { maxDays = 7 }: { maxDays?: number } = {}): number {
  const match = /^(\d+)\s*(m|h|d)$/i.exec(input.trim());
  if (!match) throw new InputError("Invalid TTL");
  const ms = Number(match[1]) * TTL_MS[match[2].toLowerCase() as keyof typeof TTL_MS];
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new InputError("TTL must be positive and finite");
  if (ms > maxDays * 86_400_000) throw new InputError(`TTL cannot exceed ${maxDays} days`);
  return ms;
}

export function verifyHash(secret: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashSecret(secret), "utf8");
  const expected = Buffer.from(expectedHash, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
