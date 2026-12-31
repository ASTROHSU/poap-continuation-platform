import {
  startAuthentication,
  startRegistration,
  WebAuthnError,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";

export interface PasskeySummary {
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export type PasskeyRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

const root = "/api/admin/issuer";
const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });

export async function loginWithPasskey(request: PasskeyRequest): Promise<{ email: string }> {
  const { challengeId, options } = await request<{
    challengeId: string;
    options: PublicKeyCredentialRequestOptionsJSON;
  }>(`${root}/passkey-login/options`, post({}));
  const response = await prompt(() => startAuthentication({ optionsJSON: options }));
  return request(`${root}/passkey-login`, post({ challengeId, response }));
}

export async function addPasskey(
  request: PasskeyRequest,
  label: string,
  recovery?: string,
): Promise<void> {
  const { challengeId, options } = await request<{
    challengeId: string;
    options: PublicKeyCredentialCreationOptionsJSON;
  }>(`${root}/passkeys/options`, post(recovery ? { recovery } : {}));
  const response = await prompt(() => startRegistration({ optionsJSON: options }));
  await request(`${root}/passkeys`, post({ challengeId, response, label }));
}

async function prompt<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (
      error instanceof WebAuthnError &&
      error.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED"
    )
      throw new Error("這台裝置或這支金鑰已經註冊過了。");
    if (error instanceof Error && error.name === "NotAllowedError")
      throw new Error("Passkey 沒有完成，可能是取消或逾時，請再試一次。");
    throw error;
  }
}
