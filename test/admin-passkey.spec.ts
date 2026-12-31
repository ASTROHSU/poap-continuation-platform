import { applyD1Migrations, createExecutionContext, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/worker/index";
import gateway from "../workers/admin-gateway/index";

const ORIGIN = "https://admin.example.test";
const RP_ID = "admin.example.test";
const bindings = {
  ...env,
  APP_MODE: "live-only",
  ISSUER_ADMIN_EMAILS: "admin@example.test",
  ISSUER_ADMIN_AUTH_MODE: "passkey",
  ISSUER_ADMIN_ORIGIN: ORIGIN,
  ISSUER_ADMIN_RP_ID: RP_ID,
  ISSUER_ADMIN_AUDIT_ADDRESS: "0x336a3fb6ac5e50096644589254cd6c6f96aec97a",
} as any;

const b64 = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const utf8 = (value: string) => new TextEncoder().encode(value);
const join = (...parts: Uint8Array[]) => new Uint8Array(parts.flatMap((part) => [...part]));
const sha = async (value: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", value as BufferSource));

/** A minimal software authenticator producing real ES256 signatures. */
async function authenticator() {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
  const id = crypto.getRandomValues(new Uint8Array(16));
  // CBOR map {1: 2, 3: -7, -1: 1, -2: x, -3: y}
  const cose = join(
    new Uint8Array([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32]),
    raw.slice(1, 33),
    new Uint8Array([0x22, 0x58, 32]),
    raw.slice(33),
  );
  const client = (type: string, challenge: string, origin: string) =>
    utf8(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    id: b64(id),
    async create(challenge: string) {
      const authData = join(
        await sha(utf8(RP_ID)),
        new Uint8Array([0x45, 0, 0, 0, 0]),
        new Uint8Array(16),
        new Uint8Array([0, id.length]),
        id,
        cose,
      );
      const attestation = join(
        new Uint8Array([0xa3, 0x63]),
        utf8("fmt"),
        new Uint8Array([0x64]),
        utf8("none"),
        new Uint8Array([0x67]),
        utf8("attStmt"),
        new Uint8Array([0xa0, 0x68]),
        utf8("authData"),
        new Uint8Array([0x58, authData.length]),
        authData,
      );
      return {
        id: b64(id),
        rawId: b64(id),
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: b64(client("webauthn.create", challenge, ORIGIN)),
          attestationObject: b64(attestation),
          transports: ["internal"],
        },
      };
    },
    async get(challenge: string, { origin = ORIGIN, flags = 0x05 } = {}) {
      const authData = join(await sha(utf8(RP_ID)), new Uint8Array([flags, 0, 0, 0, 0]));
      const clientData = client("webauthn.get", challenge, origin);
      const signature = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          keys.privateKey,
          join(authData, await sha(clientData)) as BufferSource,
        ),
      );
      const integer = (value: Uint8Array) => {
        let start = 0;
        while (start < 31 && value[start] === 0) start += 1;
        const body =
          value[start] & 0x80 ? join(new Uint8Array([0]), value.slice(start)) : value.slice(start);
        return join(new Uint8Array([2, body.length]), body);
      };
      const der = join(integer(signature.slice(0, 32)), integer(signature.slice(32)));
      return {
        id: b64(id),
        rawId: b64(id),
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: b64(clientData),
          authenticatorData: b64(authData),
          signature: b64(join(new Uint8Array([0x30, der.length]), der)),
        },
      };
    },
  };
}

// Requests travel through the real gateway, so cookie and origin handling are covered too.
async function call(
  path: string,
  { method = "GET", body, cookie, env: overrides = {}, origin = ORIGIN }: any = {},
) {
  const backend = {
    fetch: (request: Request) =>
      worker.fetch(request, { ...bindings, ...overrides }, createExecutionContext()),
  };
  return gateway.fetch(
    new Request(`${ORIGIN}/api/admin/issuer/${path}`, {
      method,
      headers: {
        origin,
        "content-type": "application/json",
        "cf-connecting-ip": crypto.randomUUID(),
        ...(cookie ? { cookie: `unrelated=1; ${cookie}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    {
      ADMIN_BACKEND: backend,
      ADMIN_GATEWAY_SECRET: "g".repeat(48),
      FRONTEND_ORIGIN: "https://frontend.example.test",
      ISSUER_ADMIN_AUTH_MODE: "passkey",
    } as any,
  );
}
const post = (path: string, body: unknown, extra = {}) =>
  call(path, { method: "POST", body, ...extra });

async function seedRecovery(email = "admin@example.test", expiresIn = 900) {
  const code = crypto.randomUUID() + crypto.randomUUID();
  const hash = [...(await sha(utf8(code)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const now = Math.floor(Date.now() / 1000);
  await bindings.LIVE_DB.prepare(
    `INSERT INTO issuer_admin_passkey_challenges
     (challenge_id,challenge,kind,authorized_email,expires_at,created_at) VALUES (?,'recovery','registration',?,?,?)`,
  )
    .bind(hash, email, now + expiresIn, now)
    .run();
  return code;
}
async function register(device: any, auth: { recovery?: string; cookie?: string }) {
  const start = await post(
    "passkeys/options",
    auth.recovery ? { recovery: auth.recovery } : {},
    auth.cookie ? { cookie: auth.cookie } : {},
  );
  if (start.status !== 200) return start;
  const { challengeId, options } = (await start.json()) as any;
  return post("passkeys", {
    challengeId,
    response: await device.create(options.challenge),
    label: "測試金鑰",
  });
}
async function login(device: any, tweak = {}, env = {}) {
  const { challengeId, options } = (await (
    await post("passkey-login/options", {}, { env })
  ).json()) as any;
  const body = { challengeId, response: await device.get(options.challenge, tweak) };
  return { body, response: await post("passkey-login", body, { env }) };
}
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0];

describe("passkey-only administration", () => {
  let first: Awaited<ReturnType<typeof authenticator>>;
  beforeAll(async () => {
    await applyD1Migrations(bindings.LIVE_DB, bindings.TEST_LIVE_MIGRATIONS);
    first = await authenticator();
    expect((await register(first, { recovery: await seedRecovery() })).status).toBe(201);
  });

  it("opens the admin API with one passkey and closes it on sign-out", async () => {
    expect((await call("events")).status).toBe(401);
    const { response } = await login(first);
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toMatch(
      /^__Host-titsia_admin=.+; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200$/,
    );
    const cookie = cookieOf(response);
    expect((await call("events", { cookie })).status).toBe(200);
    expect(await (await call("session", { cookie })).json()).toEqual({
      email: "admin@example.test",
      passkeyOnly: true,
    });
    await call("session", { method: "DELETE", cookie });
    expect((await call("events", { cookie })).status).toBe(401);
  });

  it("rejects replays, foreign origins, missing user verification and unknown keys", async () => {
    const { body, response } = await login(first);
    expect(response.status).toBe(200);
    expect((await post("passkey-login", body)).status).toBe(401);
    expect((await login(first, { origin: "https://evil.example" })).response.status).toBe(401);
    expect((await login(first, { flags: 0x01 })).response.status).toBe(401);
    expect((await login(await authenticator())).response.status).toBe(401);
    const impostor = await authenticator();
    const { challengeId, options } = (await (
      await post("passkey-login/options", {})
    ).json()) as any;
    const forged = { ...(await impostor.get(options.challenge)), id: first.id, rawId: first.id };
    expect((await post("passkey-login", { challengeId, response: forged })).status).toBe(401);
  });

  it("ends access immediately when an administrator leaves the allowlist or a session expires", async () => {
    const cookie = cookieOf((await login(first)).response);
    const removed = { ISSUER_ADMIN_EMAILS: "someone@example.test" };
    expect((await call("events", { cookie, env: removed })).status).toBe(401);
    expect((await login(first, {}, removed)).response.status).toBe(401);
    await bindings.LIVE_DB.prepare("UPDATE issuer_admin_sessions SET expires_at = 1").run();
    expect((await call("events", { cookie })).status).toBe(401);
  });

  it("registers more keys only for signed-in administrators and never removes the last", async () => {
    const second = await authenticator();
    expect((await register(second, {})).status).toBe(401);
    const cookie = cookieOf((await login(first)).response);
    expect((await register(second, { cookie })).status).toBe(201);
    expect((await register(second, { cookie })).status).toBe(409);
    const other = cookieOf((await login(second)).response);
    expect((await call(`passkeys/${second.id}`, { method: "DELETE" })).status).toBe(401);
    expect((await call(`passkeys/${second.id}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await call("events", { cookie: other })).status).toBe(401);
    expect((await call(`passkeys/${first.id}`, { method: "DELETE", cookie })).status).toBe(409);
    expect((await call("events", { cookie })).status).toBe(200);
  });

  it("accepts a recovery link once, before it expires, for administrators only", async () => {
    const code = await seedRecovery();
    expect((await register(await authenticator(), { recovery: code })).status).toBe(201);
    expect((await register(await authenticator(), { recovery: code })).status).toBe(401);
    const expired = await seedRecovery("admin@example.test", -1);
    expect((await register(await authenticator(), { recovery: expired })).status).toBe(401);
    const stranger = await seedRecovery("stranger@example.test");
    expect((await register(await authenticator(), { recovery: stranger })).status).toBe(401);
  });

  it("refuses cross-site writes and ignores Magic credentials", async () => {
    expect(
      (await post("passkey-login/options", {}, { origin: "https://evil.example" })).status,
    ).toBe(403);
    const direct = await worker.fetch(
      new Request("https://worker.example/api/admin/issuer/events", {
        headers: {
          authorization: `Bearer ${"t".repeat(64)}`,
          "x-issuer-email": "admin@example.test",
        },
      }),
      bindings,
      createExecutionContext(),
    );
    expect(direct.status).toBe(401);
  });

  it("still demands Cloudflare Access for everything until passkey mode is switched on", async () => {
    const env = { ISSUER_ADMIN_AUTH_MODE: undefined };
    const cookie = cookieOf((await login(first)).response);
    for (const response of [
      await call("events", { cookie, env }),
      await call("session", { env }),
      await post("passkey-login/options", {}, { env }),
    ])
      expect(await response.json()).toMatchObject({ code: "access_required" });
  });
});
