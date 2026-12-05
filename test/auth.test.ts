import { createPublicKey, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, type Mock, test, vi } from "vitest";
import { KILO_API_BASE } from "../src/api.ts";
import {
	abortableSleep,
	createDeviceKey,
	dpopProof,
	getAgentDir,
	getCredentialOrganizationId,
	getEffectiveOrganizationId,
	getEnvOrganizationId,
	getKiloAccess,
	loginKilo,
	readStoredKiloCredentials,
	refreshKiloToken,
	revokeAbandonedKiloGrant,
	selectKiloOrganization,
} from "../src/auth.ts";

const UTS_ISSUER = "https://uts.kiloapps.io";
const PROFILE_SCOPE = "kilo-api:profile.read";
const GATEWAY_SCOPE = "kilo-gateway:inference";
const temporaryDirectories: string[] = [];

function base64urlJson(value: unknown): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function sidOf(hex: string): string {
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const grantHex = "00112233445566778899aabbccddeeff";
const sid = sidOf(grantHex);
const refresh = `kilo_rt_${Buffer.from(grantHex, "hex").toString("base64url")}${"A".repeat(43)}`;

function accessToken(claims: Record<string, unknown>): string {
	return `${base64urlJson({ alg: "ES256", typ: "JWT" })}.${base64urlJson(claims)}.signature`;
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		iss: UTS_ISSUER,
		sub: "account-id",
		sid,
		aud: "kilo-api",
		scope: PROFILE_SCOPE,
		client_id: "kilo-cli",
		exp: Math.floor(Date.now() / 1000) + 600,
		...overrides,
	};
}

function mintResponse(overrides: { profile?: string; gateway?: string; refreshToken?: string } = {}): Response {
	const profile = overrides.profile ?? accessToken(claims());
	const gateway =
		overrides.gateway ??
		accessToken(claims({ aud: "kilo-gateway", scope: GATEWAY_SCOPE, exp: Math.floor(Date.now() / 1000) + 600 }));
	return new Response(
		JSON.stringify({
			access_token: profile,
			token_type: "Bearer",
			expires_in: 600,
			scope: PROFILE_SCOPE,
			issued_tokens: [
				{
					access_token: profile,
					token_type: "Bearer",
					expires_in: 600,
					audience: "kilo-api",
					scope: PROFILE_SCOPE,
				},
				{
					access_token: gateway,
					token_type: "Bearer",
					expires_in: 600,
					audience: "kilo-gateway",
					scope: GATEWAY_SCOPE,
				},
			],
			refresh_token: overrides.refreshToken ?? refresh,
			refresh_token_expires_in: 2_592_000,
		}),
		{ status: 200, headers: { "Content-Type": "application/json" } },
	);
}

function oauthError(code: string, status = 400, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify({ error: code }), { status, headers });
}

function deviceResponse(overrides: Record<string, unknown> = {}): Response {
	return new Response(
		JSON.stringify({
			device_code: "device-code",
			user_code: "CSHK-LBNC",
			verification_uri: `${UTS_ISSUER}/device`,
			verification_uri_complete: `${UTS_ISSUER}/device#user_code=CSHK-LBNC`,
			expires_in: 600,
			interval: 5,
			...overrides,
		}),
		{ status: 200, headers: { "Content-Type": "application/json" } },
	);
}

function profileResponse(): Response {
	return new Response(JSON.stringify({ organizations: [] }), { status: 200 });
}

function loginCallbacks(overrides: Partial<OAuthLoginCallbacks> = {}): OAuthLoginCallbacks {
	return {
		onAuth: vi.fn(),
		onDeviceCode: vi.fn(),
		onPrompt: vi.fn().mockResolvedValue(""),
		onSelect: vi.fn().mockResolvedValue(undefined),
		...overrides,
	};
}

function fetchSequence(responses: Response[]): Mock<typeof fetch> {
	const fetchMock = vi.fn<typeof fetch>();
	for (const response of responses) fetchMock.mockResolvedValueOnce(response);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

function formBody(init: RequestInit | undefined): URLSearchParams {
	const body = init?.body;
	if (!(body instanceof URLSearchParams)) throw new Error("expected a form body");
	return body;
}

function storedCredential(overrides: Record<string, unknown> = {}): OAuthCredentials {
	return {
		type: "oauth",
		refresh,
		access: "gateway-token",
		apiAccess: "profile-token",
		dpopKey: createDeviceKey(),
		expires: Date.now() + 10 * 60_000,
		...overrides,
	};
}

function withAuthFile(contents: string): string {
	const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
	temporaryDirectories.push(directory);
	writeFileSync(join(directory, "auth.json"), contents);
	vi.stubEnv("PI_CODING_AGENT_DIR", directory);
	return directory;
}

function withStoredCredential(overrides: Record<string, unknown> = {}): string {
	return withAuthFile(JSON.stringify({ kilo: storedCredential(overrides) }));
}

function markerPath(directory: string): string {
	return join(directory, "kilo-uts-grant.json");
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("device keys", () => {
	test("creates a P-256 key a DPoP proof can be signed with", () => {
		const key = createDeviceKey();
		const proof = dpopProof(key, `${UTS_ISSUER}/token`);
		const [header, payload, signature = ""] = proof.split(".");

		expect(JSON.parse(Buffer.from(header ?? "", "base64url").toString("utf8"))).toEqual({
			alg: "ES256",
			typ: "dpop+jwt",
			jwk: expect.objectContaining({ crv: "P-256", kty: "EC" }),
		});
		const signed = JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8"));
		expect(signed).toMatchObject({ htm: "POST", htu: `${UTS_ISSUER}/token` });
		expect(signed.iat).toBe(Math.floor(Date.now() / 1000));
		expect(signed.jti).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);

		const { jwk } = JSON.parse(Buffer.from(header ?? "", "base64url").toString("utf8"));
		const publicKey = createPublicKey({ key: jwk, format: "jwk" });
		expect(
			verify(
				"sha256",
				Buffer.from(`${header}.${payload}`),
				{ key: publicKey, dsaEncoding: "ieee-p1363" },
				Buffer.from(signature, "base64url"),
			),
		).toBe(true);
	});

	test("refuses a key that is not a P-256 private key", () => {
		expect(() => dpopProof("bm90LWEta2V5", `${UTS_ISSUER}/token`)).toThrow(
			"Kilo sign-in uses an outdated credential. Run /login kilo to sign in again.",
		);
	});

	test("signs a fresh proof for every request", () => {
		const key = createDeviceKey();
		const first = JSON.parse(
			Buffer.from(dpopProof(key, `${UTS_ISSUER}/token`).split(".")[1] ?? "", "base64url").toString("utf8"),
		);
		const second = JSON.parse(
			Buffer.from(dpopProof(key, `${UTS_ISSUER}/token`).split(".")[1] ?? "", "base64url").toString("utf8"),
		);

		expect(first.jti).not.toBe(second.jti);
	});
});

describe("abortableSleep", () => {
	test("resolves after the requested interval", async () => {
		vi.useFakeTimers();
		const promise = abortableSleep(3000);
		await vi.advanceTimersByTimeAsync(2999);
		let settled = false;
		void promise.then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await expect(promise).resolves.toBeUndefined();
	});

	test("rejects immediately when already aborted", async () => {
		const controller = new AbortController();
		controller.abort();

		await expect(abortableSleep(3000, controller.signal)).rejects.toThrow("Login cancelled");
	});

	test("rejects on mid-wait abort and clears the pending timeout", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
		const promise = abortableSleep(3000, controller.signal);

		controller.abort();

		await expect(promise).rejects.toThrow("Login cancelled");
		expect(clearTimeoutSpy).toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(3000);
	});
});

describe("getAgentDir", () => {
	test("uses PI_CODING_AGENT_DIR when set", () => {
		vi.stubEnv("PI_CODING_AGENT_DIR", "/custom/agent");

		expect(getAgentDir()).toBe("/custom/agent");
	});

	test("falls back to the homedir agent directory", () => {
		vi.stubEnv("PI_CODING_AGENT_DIR", "");

		expect(getAgentDir()).toBe(join(homedir(), ".pi", "agent"));
	});
});

describe("readStoredKiloCredentials", () => {
	test("returns a UTS credential", () => {
		const dpopKey = createDeviceKey();
		withAuthFile(
			JSON.stringify({
				kilo: { type: "oauth", refresh, access: "gateway", apiAccess: "profile", dpopKey, expires: 123 },
			}),
		);

		expect(readStoredKiloCredentials()).toEqual({
			type: "oauth",
			refresh,
			access: "gateway",
			apiAccess: "profile",
			dpopKey,
			expires: 123,
		});
	});

	test.each([
		["missing file", undefined],
		["malformed JSON", "{"],
		["non-OAuth", JSON.stringify({ kilo: { type: "api_key", access: "token" } })],
		[
			"legacy long-lived token",
			JSON.stringify({ kilo: { type: "oauth", access: "legacy", refresh: "legacy", expires: Date.now() } }),
		],
		[
			"missing API token",
			JSON.stringify({
				kilo: { type: "oauth", refresh, access: "gateway", dpopKey: createDeviceKey(), expires: 1 },
			}),
		],
		["absent kilo", JSON.stringify({ other: {} })],
	])("returns undefined for %s", (_name, contents) => {
		if (contents === undefined) {
			const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
			temporaryDirectories.push(directory);
			vi.stubEnv("PI_CODING_AGENT_DIR", directory);
		} else {
			withAuthFile(contents);
		}

		expect(readStoredKiloCredentials()).toBeUndefined();
	});
});

describe("getKiloAccess", () => {
	test("returns the environment key for both audiences", async () => {
		vi.stubEnv("KILO_API_KEY", "api-key");
		vi.stubEnv("KILO_ORG_ID", "kilo-org");
		const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
		temporaryDirectories.push(directory);
		vi.stubEnv("PI_CODING_AGENT_DIR", directory);

		await expect(getKiloAccess()).resolves.toEqual({
			apiToken: "api-key",
			gatewayToken: "api-key",
			organizationId: "kilo-org",
		});
	});

	test("returns undefined without credentials", async () => {
		vi.stubEnv("KILO_API_KEY", "");
		withAuthFile(JSON.stringify({}));

		await expect(getKiloAccess()).resolves.toBeUndefined();
	});

	test("uses a stored pair that is still valid without a request", async () => {
		withStoredCredential({
			accountId: "organization-id",
			access: "valid-gateway-token",
			apiAccess: "valid-profile-token",
		});
		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchMock);

		await expect(getKiloAccess()).resolves.toEqual({
			apiToken: "valid-profile-token",
			gatewayToken: "valid-gateway-token",
			organizationId: "organization-id",
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test("mints a new pair for a stored pair near expiry", async () => {
		withStoredCredential({
			expires: Date.now() + 1_000,
			access: "expired-gateway-token",
			apiAccess: "expired-profile-token",
		});
		const fetchMock = fetchSequence([mintResponse()]);

		const access = await getKiloAccess();

		expect(access?.organizationId).toBeUndefined();
		expect(access?.apiToken).not.toBe("expired-profile-token");
		expect(access?.gatewayToken).not.toBe("expired-gateway-token");
		expect(fetchMock).toHaveBeenCalledWith(
			`${UTS_ISSUER}/token`,
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({ DPoP: expect.stringContaining(".") }),
				body: expect.any(URLSearchParams),
			}),
		);
		const body = formBody(fetchMock.mock.calls[0]?.[1]);
		expect(body.get("grant_type")).toBe("refresh_token");
		expect(body.get("refresh_token")).toBe(refresh);
		expect(body.get("client_id")).toBe("kilo-cli");
	});

	test("keeps the stored pair when the refresh is refused", async () => {
		withStoredCredential({
			expires: Date.now() + 1_000,
			access: "refused-gateway-token",
			apiAccess: "refused-profile-token",
		});
		fetchSequence([oauthError("invalid_grant")]);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

		await expect(getKiloAccess()).resolves.toEqual({
			apiToken: "refused-profile-token",
			gatewayToken: "refused-gateway-token",
			organizationId: undefined,
		});
		expect(warn).toHaveBeenCalledWith(
			"[kilo] Failed to refresh Kilo sign-in:",
			"Kilo sign-in is no longer active. Run /login kilo to sign in again.",
		);
	});
});

describe("refreshKiloToken", () => {
	test("returns the exact same credentials when they are still valid", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1000);
		const credentials = storedCredential({ expires: 1000 + 5 * 60_000 });

		await expect(refreshKiloToken(credentials)).resolves.toBe(credentials);
	});

	test("mints a pair and keeps the grant and account", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
		const credentials = storedCredential({ expires: 1_000_000, accountId: "organization-id" });
		fetchSequence([mintResponse()]);

		const refreshed = await refreshKiloToken(credentials);

		expect(refreshed).toMatchObject({
			refresh,
			dpopKey: credentials.dpopKey,
			accountId: "organization-id",
		});
		expect(refreshed.access).not.toBe("gateway-token");
		expect(refreshed.apiAccess).not.toBe("profile-token");
		expect(refreshed.expires).toBeGreaterThan(1_000_000);
	});

	test("rejects a legacy credential with the exact message", async () => {
		await expect(refreshKiloToken({ access: "legacy", refresh: "legacy", expires: 0 })).rejects.toThrow(
			"Kilo sign-in uses an outdated credential. Run /login kilo to sign in again.",
		);
	});

	test("reports an inactive grant without retrying", async () => {
		const credentials = storedCredential({ expires: 0 });
		const fetchMock = fetchSequence([oauthError("invalid_grant")]);

		await expect(refreshKiloToken(credentials)).rejects.toThrow(
			"Kilo sign-in is no longer active. Run /login kilo to sign in again.",
		);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	test("retries a temporarily unavailable issuer twice, then reports it", async () => {
		vi.useFakeTimers();
		const credentials = storedCredential({ expires: 0 });
		const fetchMock = fetchSequence([
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
		]);

		const promise = refreshKiloToken(credentials);
		const rejection = expect(promise).rejects.toThrow("Kilo sign-in is temporarily unavailable. Please try again.");
		await vi.advanceTimersByTimeAsync(3000);
		await rejection;
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	test("recovers when a retry succeeds", async () => {
		vi.useFakeTimers();
		const credentials = storedCredential({ expires: 0 });
		fetchSequence([oauthError("temporarily_unavailable", 503), mintResponse()]);

		const promise = refreshKiloToken(credentials);
		await vi.advanceTimersByTimeAsync(1000);

		await expect(promise).resolves.toMatchObject({ refresh });
	});
});

describe("loginKilo", () => {
	test("runs the UTS device grant and returns both audience tokens", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile(JSON.stringify({}));
		const fetchMock = fetchSequence([deviceResponse(), mintResponse(), profileResponse()]);
		const onDeviceCode = vi.fn();
		const onProgress = vi.fn();
		const onAuth = vi.fn();

		const promise = loginKilo(loginCallbacks({ onDeviceCode, onProgress, onAuth }));
		await vi.advanceTimersByTimeAsync(5000);
		const credentials = await promise;

		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
			`${UTS_ISSUER}/device_authorization`,
			`${UTS_ISSUER}/token`,
			`${KILO_API_BASE}/api/profile`,
		]);
		const startBody = formBody(fetchMock.mock.calls[0]?.[1]);
		expect(startBody.get("client_id")).toBe("kilo-cli");
		expect(startBody.get("scope")).toBe(`${PROFILE_SCOPE} ${GATEWAY_SCOPE}`);
		const tokenBody = formBody(fetchMock.mock.calls[1]?.[1]);
		expect(tokenBody.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
		expect(tokenBody.get("device_code")).toBe("device-code");
		expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({ DPoP: expect.any(String) });
		expect(fetchMock.mock.calls[2]?.[1]?.headers).toMatchObject({ Authorization: `Bearer ${credentials.apiAccess}` });

		expect(onDeviceCode).toHaveBeenCalledWith({
			userCode: "CSHK-LBNC",
			verificationUri: `${UTS_ISSUER}/device`,
			intervalSeconds: 5,
			expiresInSeconds: 600,
		});
		expect(onAuth).not.toHaveBeenCalled();
		expect(onProgress.mock.calls).toEqual([
			["Starting Kilo sign-in..."],
			["Waiting for browser authorization..."],
			["Login successful!"],
			["Fetching Kilo profile..."],
		]);
		expect(credentials).toMatchObject({ refresh, access: credentials.access, apiAccess: credentials.apiAccess });
		expect(credentials.access).not.toBe(credentials.apiAccess);
		expect(credentials.expires).toBeGreaterThan(Date.now());
		expect(JSON.parse(readFileSync(markerPath(directory), "utf8"))).toEqual({ refresh });
	});

	test("keeps polling at the interval while authorization is pending", async () => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		const fetchMock = fetchSequence([
			deviceResponse(),
			oauthError("authorization_pending"),
			oauthError("authorization_pending"),
			mintResponse(),
			profileResponse(),
		]);

		const promise = loginKilo(loginCallbacks());
		await vi.advanceTimersByTimeAsync(5000);
		await vi.advanceTimersByTimeAsync(5000);
		await vi.advanceTimersByTimeAsync(5000);

		await expect(promise).resolves.toMatchObject({ refresh });
		expect(fetchMock).toHaveBeenCalledTimes(5);
	});

	test("grows the poll interval on slow_down", async () => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		const fetchMock = fetchSequence([deviceResponse(), oauthError("slow_down"), mintResponse(), profileResponse()]);

		const promise = loginKilo(loginCallbacks());
		await vi.advanceTimersByTimeAsync(5000);
		await vi.advanceTimersByTimeAsync(5000);
		await vi.advanceTimersByTimeAsync(4999);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);

		await expect(promise).resolves.toMatchObject({ refresh });
	});

	test.each([
		["access_denied", "Authorization denied by user."],
		["expired_token", "Authorization code expired. Please try again."],
	])("throws the exact message for %s", async (code, message) => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		fetchSequence([deviceResponse(), oauthError(code)]);

		const promise = loginKilo(loginCallbacks());
		const rejection = expect(promise).rejects.toThrow(message);
		await vi.advanceTimersByTimeAsync(5000);
		await rejection;
	});

	test("throws when the issuer omits the refresh grant", async () => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		const body = await mintResponse().json();
		const withoutRefresh = { ...body, refresh_token: undefined, refresh_token_expires_in: undefined };
		fetchSequence([deviceResponse(), new Response(JSON.stringify(withoutRefresh), { status: 200 })]);

		const promise = loginKilo(loginCallbacks());
		const rejection = expect(promise).rejects.toThrow("Kilo did not issue a refresh grant. Please try again.");
		await vi.advanceTimersByTimeAsync(5000);
		await rejection;
	});

	test("rejects a response that omits one audience", async () => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		const response = await mintResponse().json();
		const shortened = { ...response, issued_tokens: response.issued_tokens.slice(0, 1) };
		fetchSequence([deviceResponse(), new Response(JSON.stringify(shortened), { status: 200 })]);

		const promise = loginKilo(loginCallbacks());
		const rejection = expect(promise).rejects.toThrow("Kilo returned an invalid sign-in response. Please try again.");
		await vi.advanceTimersByTimeAsync(5000);
		await rejection;
	});

	test("rejects tokens bound to another grant", async () => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		const otherGrant = `kilo_rt_${Buffer.from("ff".repeat(16), "hex").toString("base64url")}${"A".repeat(43)}`;
		fetchSequence([deviceResponse(), mintResponse({ refreshToken: otherGrant })]);

		const promise = loginKilo(loginCallbacks());
		const rejection = expect(promise).rejects.toThrow("Kilo returned an invalid sign-in response. Please try again.");
		await vi.advanceTimersByTimeAsync(5000);
		await rejection;
	});

	test("reports the device authorization rate limit without retrying", async () => {
		withAuthFile(JSON.stringify({}));
		const fetchMock = fetchSequence([oauthError("slow_down", 429)]);

		await expect(loginKilo(loginCallbacks())).rejects.toThrow(
			"Too many pending Kilo sign-in requests. Please try again later.",
		);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	test("retries a temporarily unavailable device authorization twice", async () => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		const fetchMock = fetchSequence([
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
		]);

		const promise = loginKilo(loginCallbacks());
		const rejection = expect(promise).rejects.toThrow("Kilo sign-in is temporarily unavailable. Please try again.");
		await vi.advanceTimersByTimeAsync(3000);
		await rejection;
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	test("times out when the device code expires", async () => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		fetchSequence([deviceResponse({ expires_in: 5 })]);

		const promise = loginKilo(loginCallbacks());
		const rejection = expect(promise).rejects.toThrow("Authentication timed out. Please try again.");
		await vi.advanceTimersByTimeAsync(10_000);
		await rejection;
	});

	test("throws Login cancelled when aborted", async () => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		fetchSequence([deviceResponse()]);
		const controller = new AbortController();

		const promise = loginKilo(loginCallbacks({ signal: controller.signal }));
		const rejection = expect(promise).rejects.toThrow("Login cancelled");
		controller.abort();
		await rejection;
	});

	test("revokes the grant a previous sign-in recorded", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile(JSON.stringify({}));
		writeFileSync(markerPath(directory), JSON.stringify({ refresh }));
		const fetchMock = fetchSequence([
			new Response(null, { status: 200 }),
			deviceResponse(),
			mintResponse(),
			profileResponse(),
		]);

		const promise = loginKilo(loginCallbacks());
		await vi.advanceTimersByTimeAsync(5000);
		await promise;

		expect(fetchMock.mock.calls[0]?.[0]).toBe(`${UTS_ISSUER}/revoke`);
		const revokeBody = formBody(fetchMock.mock.calls[0]?.[1]);
		expect(revokeBody.get("token")).toBe(refresh);
		expect(revokeBody.get("client_id")).toBe("kilo-cli");
		expect(JSON.parse(readFileSync(markerPath(directory), "utf8"))).toEqual({ refresh });
	});
});

describe("revokeAbandonedKiloGrant", () => {
	test("revokes the recorded grant after Pi removed the credential", async () => {
		const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
		temporaryDirectories.push(directory);
		vi.stubEnv("PI_CODING_AGENT_DIR", directory);
		writeFileSync(markerPath(directory), JSON.stringify({ refresh }));
		const fetchMock = fetchSequence([new Response(null, { status: 200 })]);

		await revokeAbandonedKiloGrant();

		expect(fetchMock).toHaveBeenCalledWith(`${UTS_ISSUER}/revoke`, expect.objectContaining({ method: "POST" }));
		expect(existsSync(markerPath(directory))).toBe(false);
	});

	test("keeps the grant while a credential is stored", async () => {
		const directory = withStoredCredential();
		writeFileSync(markerPath(directory), JSON.stringify({ refresh }));
		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchMock);

		await revokeAbandonedKiloGrant();

		expect(fetchMock).not.toHaveBeenCalled();
		expect(existsSync(markerPath(directory))).toBe(true);
	});

	test("keeps the marker when auth.json cannot be read", async () => {
		const directory = withAuthFile("{");
		writeFileSync(markerPath(directory), JSON.stringify({ refresh }));
		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchMock);

		await revokeAbandonedKiloGrant();

		expect(fetchMock).not.toHaveBeenCalled();
		expect(existsSync(markerPath(directory))).toBe(true);
	});

	test("keeps the marker when the issuer is unavailable", async () => {
		const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
		temporaryDirectories.push(directory);
		vi.stubEnv("PI_CODING_AGENT_DIR", directory);
		writeFileSync(markerPath(directory), JSON.stringify({ refresh }));
		vi.useFakeTimers();
		fetchSequence([
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
		]);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);

		const promise = revokeAbandonedKiloGrant();
		await vi.advanceTimersByTimeAsync(3000);
		await promise;

		expect(existsSync(markerPath(directory))).toBe(true);
	});
});

describe("selectKiloOrganization", () => {
	test("fetches the profile with the token and reports progress", async () => {
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ organizations: [] })));
		vi.stubGlobal("fetch", fetchMock);
		const onProgress = vi.fn();

		await selectKiloOrganization("access-token", { onProgress });

		expect(fetchMock).toHaveBeenCalledWith(`${KILO_API_BASE}/api/profile`, {
			headers: {
				Authorization: "Bearer access-token",
				"Content-Type": "application/json",
			},
		});
		expect(onProgress).toHaveBeenCalledWith("Fetching Kilo profile...");
	});

	test("returns a matching environment organization without prompting", async () => {
		vi.stubEnv("KILO_ORG_ID", "org-2");
		vi.stubGlobal(
			"fetch",
			vi
				.fn<typeof fetch>()
				.mockResolvedValue(new Response(JSON.stringify({ organizations: [{ id: "org-2", name: "Org 2" }] }))),
		);
		const onSelect = vi.fn();

		await expect(selectKiloOrganization("token", { onSelect })).resolves.toBe("org-2");
		expect(onSelect).not.toHaveBeenCalled();
	});

	test("returns the environment fallback without onSelect or organizations", async () => {
		vi.stubEnv("KILO_ORG_ID", "env-org");
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ organizations: [] }))),
		);

		await expect(selectKiloOrganization("token", {})).resolves.toBe("env-org");
	});

	test("falls through to picker when environment organization is absent from profile", async () => {
		vi.stubEnv("KILO_ORG_ID", "env-org");
		vi.stubGlobal(
			"fetch",
			vi
				.fn<typeof fetch>()
				.mockResolvedValue(new Response(JSON.stringify({ organizations: [{ id: "other-org", name: "Other" }] }))),
		);
		const onSelect = vi.fn().mockResolvedValue("other-org");

		await expect(selectKiloOrganization("token", { onSelect })).resolves.toBe("other-org");
		expect(onSelect).toHaveBeenCalled();
	});

	test("returns environment fallback when organization is absent and no picker exists", async () => {
		vi.stubEnv("KILO_ORG_ID", "env-org");
		vi.stubGlobal(
			"fetch",
			vi
				.fn<typeof fetch>()
				.mockResolvedValue(new Response(JSON.stringify({ organizations: [{ id: "other-org", name: "Other" }] }))),
		);

		await expect(selectKiloOrganization("token", {})).resolves.toBe("env-org");
	});

	test("offers personal first and formats organization roles exactly", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>().mockResolvedValue(
				new Response(
					JSON.stringify({
						organizations: [
							{ id: "org-1", name: "First", role: "admin" },
							{ id: "org-2", name: "Second" },
						],
					}),
				),
			),
		);
		const onSelect = vi.fn().mockResolvedValue("org-2");

		await selectKiloOrganization("token", { onSelect });

		expect(onSelect).toHaveBeenCalledWith({
			message: "Select Kilo account",
			options: [
				{ id: "personal", label: "Personal Account" },
				{ id: "org-1", label: "First (admin)" },
				{ id: "org-2", label: "Second" },
			],
		});
	});

	test.each([undefined, "personal"])("returns undefined for cancel or personal: %j", async (selected) => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn<typeof fetch>()
				.mockResolvedValue(new Response(JSON.stringify({ organizations: [{ id: "org-1", name: "Org 1" }] }))),
		);
		const onSelect = vi.fn().mockResolvedValue(selected);

		await expect(selectKiloOrganization("token", { onSelect })).resolves.toBeUndefined();
	});

	test("returns the selected organization ID", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn<typeof fetch>()
				.mockResolvedValue(new Response(JSON.stringify({ organizations: [{ id: "org-1", name: "Org 1" }] }))),
		);

		await expect(selectKiloOrganization("token", { onSelect: vi.fn().mockResolvedValue("org-1") })).resolves.toBe(
			"org-1",
		);
	});

	test("logs the exact warning and returns environment fallback on profile failure", async () => {
		vi.stubEnv("KILO_ORG_ID", "env-org");
		vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue(new Error("network failure")));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

		await expect(selectKiloOrganization("token", {})).resolves.toBe("env-org");
		expect(warn).toHaveBeenCalledWith(
			"[kilo] Failed to fetch profile for organization selection:",
			"network failure",
		);
	});
});

describe("organization helpers", () => {
	test.each([
		["KILO_ORG_ID", "primary", "fallback", "primary"],
		["KILOCODE_ORGANIZATION_ID", "", "fallback", "fallback"],
	])("getEnvOrganizationId uses %s", (_name, kilo, kilocode, expected) => {
		vi.stubEnv("KILO_ORG_ID", kilo);
		vi.stubEnv("KILOCODE_ORGANIZATION_ID", kilocode);

		expect(getEnvOrganizationId()).toBe(expected);
	});

	test("getEnvOrganizationId returns undefined when both are absent", () => {
		const kilo = process.env.KILO_ORG_ID;
		const kilocode = process.env.KILOCODE_ORGANIZATION_ID;
		delete process.env.KILO_ORG_ID;
		delete process.env.KILOCODE_ORGANIZATION_ID;

		try {
			expect(getEnvOrganizationId()).toBeUndefined();
		} finally {
			if (kilo === undefined) delete process.env.KILO_ORG_ID;
			else process.env.KILO_ORG_ID = kilo;
			if (kilocode === undefined) delete process.env.KILOCODE_ORGANIZATION_ID;
			else process.env.KILOCODE_ORGANIZATION_ID = kilocode;
		}
	});

	test("returns a nonempty account ID untrimmed", () => {
		expect(getCredentialOrganizationId({ accountId: "  organization-id  " })).toBe("  organization-id  ");
	});

	test.each([undefined, "   "])("returns undefined for missing or whitespace account ID: %j", (accountId) => {
		expect(getCredentialOrganizationId({ accountId })).toBeUndefined();
	});

	test("prefers credential organization over environment", () => {
		vi.stubEnv("KILO_ORG_ID", "env-id");

		expect(getEffectiveOrganizationId({ accountId: "credential-id" })).toBe("credential-id");
	});

	test("falls back to environment organization", () => {
		vi.stubEnv("KILO_ORG_ID", "env-id");

		expect(getEffectiveOrganizationId()).toBe("env-id");
	});

	test("returns undefined when credential and environment organizations are absent", () => {
		const kilo = process.env.KILO_ORG_ID;
		const kilocode = process.env.KILOCODE_ORGANIZATION_ID;
		delete process.env.KILO_ORG_ID;
		delete process.env.KILOCODE_ORGANIZATION_ID;

		try {
			expect(getEffectiveOrganizationId()).toBeUndefined();
		} finally {
			if (kilo === undefined) delete process.env.KILO_ORG_ID;
			else process.env.KILO_ORG_ID = kilo;
			if (kilocode === undefined) delete process.env.KILOCODE_ORGANIZATION_ID;
			else process.env.KILOCODE_ORGANIZATION_ID = kilocode;
		}
	});
});
