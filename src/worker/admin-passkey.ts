import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { randomToken, sha256Hex } from "./email-auth";
import type { Bindings } from "./types";
import { ApiError, normalizeAddress } from "./validation";

const SESSION_COOKIE = "__Host-titsia_admin";
const SESSION_TTL_SECONDS = 12 * 60 * 60;
const CHALLENGE_TTL_SECONDS = 5 * 60;

type PasskeyEnv = Pick<
  Bindings,
  | "LIVE_DB"
  | "ISSUER_ADMIN_EMAILS"
  | "ISSUER_ADMIN_ORIGIN"
  | "ISSUER_ADMIN_RP_ID"
  | "ISSUER_ADMIN_AUDIT_ADDRESS"
>;

interface PasskeyRow {
  credential_id: string;
  public_key: string;
  counter: number;
  transports: string;
  created_by_email: string;
}

export interface PasskeySummary {
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** "passkey" drops Cloudflare Access and Magic; anything else keeps both as they were. */
export function passkeyOnly(env: Pick<Bindings, "ISSUER_ADMIN_AUTH_MODE">): boolean {
  return env.ISSUER_ADMIN_AUTH_MODE === "passkey";
}

const nowSeconds = () => Math.floor(Date.now() / 1_000);

function relyingParty(env: PasskeyEnv): { origin: string; rpID: string } {
  const origin = env.ISSUER_ADMIN_ORIGIN?.trim();
  const rpID = env.ISSUER_ADMIN_RP_ID?.trim();
  if (!origin || !rpID) {
    throw new ApiError(503, "Passkey 登入尚未設定。", "passkey_unconfigured");
  }
  return { origin, rpID };
}

function isAdmin(env: PasskeyEnv, email: string): boolean {
  return String(env.ISSUER_ADMIN_EMAILS || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
    .includes(email.trim().toLowerCase());
}

async function saveChallenge(
  env: PasskeyEnv,
  kind: "registration" | "authentication",
  challenge: string,
  email: string | null,
): Promise<string> {
  const id = randomToken();
  const now = nowSeconds();
  await env.LIVE_DB.prepare(
    `INSERT INTO issuer_admin_passkey_challenges
       (challenge_id, challenge, kind, authorized_email, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(await sha256Hex(id), challenge, kind, email, now + CHALLENGE_TTL_SECONDS, now)
    .run();
  return id;
}

/** Deleting the row is what makes a challenge single-use, whatever the verification result. */
async function takeChallenge(
  env: PasskeyEnv,
  kind: "registration" | "authentication",
  id: unknown,
): Promise<{ challenge: string; authorized_email: string | null }> {
  const row =
    typeof id === "string" && id.length >= 32 && id.length <= 128
      ? await env.LIVE_DB.prepare(
          `DELETE FROM issuer_admin_passkey_challenges
           WHERE challenge_id = ? AND kind = ? AND expires_at >= ?
           RETURNING challenge, authorized_email`,
        )
          .bind(await sha256Hex(id), kind, nowSeconds())
          .first<{ challenge: string; authorized_email: string | null }>()
      : null;
  if (!row) throw new ApiError(401, "驗證已逾時，請再試一次。", "passkey_challenge_invalid");
  return row;
}

export async function passkeyLoginOptions(env: PasskeyEnv) {
  const { rpID } = relyingParty(env);
  const options = await generateAuthenticationOptions({ rpID, userVerification: "required" });
  return {
    challengeId: await saveChallenge(env, "authentication", options.challenge, null),
    options,
  };
}

export async function passkeyLogin(
  env: PasskeyEnv,
  input: Record<string, unknown>,
): Promise<{ email: string; cookie: string }> {
  const { origin, rpID } = relyingParty(env);
  const { challenge } = await takeChallenge(env, "authentication", input.challengeId);
  const response = input.response as AuthenticationResponseJSON | undefined;
  const rejected = () => new ApiError(401, "這把 Passkey 無法登入。", "passkey_rejected");
  if (!response || typeof response.id !== "string") throw rejected();
  const row = await env.LIVE_DB.prepare(
    `SELECT credential_id, public_key, counter, transports, created_by_email
     FROM issuer_admin_passkeys WHERE credential_id = ?`,
  )
    .bind(response.id)
    .first<PasskeyRow>();
  if (!row || !isAdmin(env, row.created_by_email)) throw rejected();

  let counter: number;
  try {
    const result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
      credential: {
        id: row.credential_id,
        publicKey: fromBase64Url(row.public_key),
        counter: row.counter,
        transports: parseTransports(row.transports),
      },
    });
    if (!result.verified) throw rejected();
    counter = result.authenticationInfo.newCounter;
  } catch {
    throw rejected();
  }

  const token = randomToken();
  const now = nowSeconds();
  await env.LIVE_DB.batch([
    env.LIVE_DB.prepare(
      "UPDATE issuer_admin_passkeys SET counter = ?, last_used_at = ? WHERE credential_id = ?",
    ).bind(counter, now, row.credential_id),
    env.LIVE_DB.prepare(
      `INSERT INTO issuer_admin_sessions
         (session_hash, credential_id, admin_email, expires_at, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(
      await sha256Hex(token),
      row.credential_id,
      row.created_by_email,
      now + SESSION_TTL_SECONDS,
      now,
      now,
    ),
  ]);
  return { email: row.created_by_email, cookie: cookie(token, SESSION_TTL_SECONDS) };
}

export async function readPasskeySession(
  env: PasskeyEnv,
  request: Request,
): Promise<{ email: string; address: `0x${string}` } | null> {
  const token = sessionToken(request);
  if (!token) return null;
  const row = await env.LIVE_DB.prepare(
    `SELECT sessions.admin_email FROM issuer_admin_sessions sessions
     JOIN issuer_admin_passkeys passkeys ON passkeys.credential_id = sessions.credential_id
     WHERE sessions.session_hash = ? AND sessions.expires_at > ?`,
  )
    .bind(await sha256Hex(token), nowSeconds())
    .first<{ admin_email: string }>();
  if (!row || !isAdmin(env, row.admin_email)) return null;
  if (!env.ISSUER_ADMIN_AUDIT_ADDRESS) {
    throw new ApiError(503, "Passkey 登入尚未設定。", "passkey_unconfigured");
  }
  return {
    email: row.admin_email,
    address: normalizeAddress(env.ISSUER_ADMIN_AUDIT_ADDRESS) as `0x${string}`,
  };
}

export async function passkeyLogout(env: PasskeyEnv, request: Request): Promise<string> {
  const token = sessionToken(request);
  if (token) {
    await env.LIVE_DB.prepare("DELETE FROM issuer_admin_sessions WHERE session_hash = ?")
      .bind(await sha256Hex(token))
      .run();
  }
  return cookie("", 0);
}

/** Trades a one-time recovery link for the administrator email it was issued to. */
export async function redeemPasskeyRecovery(env: PasskeyEnv, id: unknown): Promise<string> {
  const { authorized_email: email } = await takeChallenge(env, "registration", id);
  if (!email || !isAdmin(env, email)) {
    throw new ApiError(401, "這個重設連結無效。", "passkey_challenge_invalid");
  }
  return email;
}

export async function passkeyRegistrationOptions(env: PasskeyEnv, email: string) {
  const { rpID } = relyingParty(env);
  const existing = await env.LIVE_DB.prepare(
    "SELECT credential_id, transports FROM issuer_admin_passkeys",
  ).all<Pick<PasskeyRow, "credential_id" | "transports">>();
  const options = await generateRegistrationOptions({
    rpID,
    rpName: "底加活動管理",
    userName: email,
    attestationType: "none",
    excludeCredentials: existing.results.map((row) => ({
      id: row.credential_id,
      transports: parseTransports(row.transports),
    })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  return {
    challengeId: await saveChallenge(env, "registration", options.challenge, email),
    options,
  };
}

/** The unguessable challenge id was only ever handed to an authorized administrator. */
export async function registerPasskey(
  env: PasskeyEnv,
  input: Record<string, unknown>,
): Promise<void> {
  const { origin, rpID } = relyingParty(env);
  const { challenge, authorized_email: email } = await takeChallenge(
    env,
    "registration",
    input.challengeId,
  );
  if (!email || !isAdmin(env, email)) {
    throw new ApiError(401, "驗證已逾時，請再試一次。", "passkey_challenge_invalid");
  }
  const response = input.response as RegistrationResponseJSON | undefined;
  const failed = () => new ApiError(400, "Passkey 註冊沒有成功。", "passkey_registration_failed");
  if (!response) throw failed();
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge: challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
  }).catch(() => {
    throw failed();
  });
  if (!result.verified) throw failed();
  const { credential, credentialDeviceType, credentialBackedUp } = result.registrationInfo;
  const label = (typeof input.label === "string" && input.label.trim().slice(0, 40)) || "Passkey";
  const inserted = await env.LIVE_DB.prepare(
    `INSERT OR IGNORE INTO issuer_admin_passkeys
       (credential_id, public_key, counter, transports, device_type, backed_up, label,
        created_by_email, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      credential.id,
      toBase64Url(credential.publicKey),
      credential.counter,
      JSON.stringify(credential.transports ?? []),
      credentialDeviceType,
      credentialBackedUp ? 1 : 0,
      label,
      email,
      nowSeconds(),
    )
    .run();
  if (!inserted.meta.changes) {
    throw new ApiError(409, "這把 Passkey 已經註冊過了。", "passkey_exists");
  }
}

export async function listPasskeys(env: PasskeyEnv): Promise<PasskeySummary[]> {
  const rows = await env.LIVE_DB.prepare(
    `SELECT credential_id, label, created_at, last_used_at
     FROM issuer_admin_passkeys ORDER BY created_at, credential_id`,
  ).all<{
    credential_id: string;
    label: string;
    created_at: number;
    last_used_at: number | null;
  }>();
  return rows.results.map((row) => ({
    id: row.credential_id,
    label: row.label,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }));
}

export async function removePasskey(env: PasskeyEnv, id: string): Promise<void> {
  // One statement, so two simultaneous removals cannot both pass the "last one" check.
  const [, removed] = await env.LIVE_DB.batch([
    env.LIVE_DB.prepare(
      `DELETE FROM issuer_admin_sessions WHERE credential_id = ?
       AND (SELECT COUNT(*) FROM issuer_admin_passkeys) > 1`,
    ).bind(id),
    env.LIVE_DB.prepare(
      `DELETE FROM issuer_admin_passkeys WHERE credential_id = ?
       AND (SELECT COUNT(*) FROM issuer_admin_passkeys) > 1`,
    ).bind(id),
  ]);
  if (!removed.meta.changes) {
    throw new ApiError(409, "至少要保留一把 Passkey。", "passkey_last_one");
  }
}

export async function prunePasskeyArtifacts(db: D1Database): Promise<void> {
  const now = nowSeconds();
  await db.batch([
    db.prepare("DELETE FROM issuer_admin_passkey_challenges WHERE expires_at < ?").bind(now),
    db.prepare("DELETE FROM issuer_admin_sessions WHERE expires_at < ?").bind(now),
  ]);
}

function sessionToken(request: Request): string | null {
  for (const part of (request.headers.get("Cookie") || "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === SESSION_COOKIE) return value.join("=") || null;
  }
  return null;
}

function cookie(token: string, maxAge: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

function parseTransports(value: string): AuthenticatorTransport[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as AuthenticatorTransport[]) : [];
  } catch {
    return [];
  }
}

function toBase64Url(value: Uint8Array): string {
  return btoa(String.fromCharCode(...value))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (character) =>
    character.charCodeAt(0),
  );
}
