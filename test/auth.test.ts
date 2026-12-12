import { createHash, createPublicKey, verify } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	watch,
	writeFileSync,
} from "node:fs";
import { request, Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Api, Model, OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, type Mock, test, vi } from "vitest";
import {
	fetchKiloBalance,
	fetchKiloModelCatalog,
	fetchKiloUsageEntries,
	KILO_API_BASE,
	KILO_GATEWAY_BASE,
} from "../src/api.ts";
import {
	abortableSleep,
	createDeviceKey,
	dpopProof,
	getCredentialOrganizationId,
	getEffectiveOrganizationId,
	getEnvOrganizationId,
	getKiloAccess,
	getKiloAccessState,
	kiloApiKey,
	loginKilo,
	readStoredKiloCredentials,
	reconcileKiloGrants,
	refreshKiloToken,
	selectKiloOrganization,
	watchKiloCredentials,
} from "../src/auth.ts";
import kiloExtension, { type KiloExtensionApi } from "../src/index.ts";

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<{ watch: typeof watch }>();
	return { ...fs, watch: vi.fn(fs.watch) };
});

const UTS_ISSUER = "https://uts.kiloapps.io";
const CLIENT_ID = "kilo-pi";
const PROFILE_SCOPE = "kilo-api:profile.read";
const GATEWAY_SCOPE = "kilo-gateway:inference";
const GRANT_DIRECTORY = "kilo-grants";
const temporaryDirectories: string[] = [];
const restoreTTY: (() => void)[] = [];

function setTTY(stream: NodeJS.ReadStream | NodeJS.WriteStream, value: boolean): void {
	const original = Object.getOwnPropertyDescriptor(stream, "isTTY");
	Object.defineProperty(stream, "isTTY", { configurable: true, value });
	restoreTTY.push(() => {
		if (original) Object.defineProperty(stream, "isTTY", original);
		else Reflect.deleteProperty(stream, "isTTY");
	});
}

function localDesktop(): void {
	for (const name of ["KILO_DEVICE_AUTH", "CI", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]) {
		vi.stubEnv(name, undefined);
	}
	vi.stubEnv("DISPLAY", ":0");
	setTTY(process.stdin, true);
	setTTY(process.stdout, true);
}

function callbackUrl(authorize: URL): URL {
	const url = new URL(authorize.searchParams.get("redirect_uri") ?? "");
	url.search = new URLSearchParams({
		code: "synthetic-code",
		state: authorize.searchParams.get("state") ?? "",
		iss: UTS_ISSUER,
	}).toString();
	return url;
}

function browse(url: URL, options?: { method?: string; headers?: Record<string, string> }) {
	const { promise, resolve, reject } = Promise.withResolvers<{
		status?: number;
		headers: Record<string, string | string[] | undefined>;
		html: string;
	}>();
	const req = request(url, { signal: AbortSignal.timeout(2000), ...options }, (response) => {
		let html = "";
		response.setEncoding("utf8").on("data", (chunk) => {
			html += chunk;
		});
		response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, html }));
		response.on("error", reject);
	});
	req.on("error", reject).end();
	return promise;
}

function browserAttempt(signal?: AbortSignal) {
	const opened = Promise.withResolvers<URL>();
	const callbacks = loginCallbacks({
		signal,
		onAuth: vi.fn(({ url }) => opened.resolve(new URL(url))),
		onDeviceCode: vi.fn(() => {
			throw new Error("Browser sign-in unexpectedly requested a device code");
		}),
	});
	const login = loginKilo(callbacks);
	void login.catch(opened.reject);
	return { login, authorize: opened.promise, callbacks };
}

function browserFetch(responses: Response[]) {
	const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
		if (url === `${UTS_ISSUER}/device_authorization`) return oauthError("invalid_request");
		const response = responses.shift();
		if (!response) throw new Error(`Unexpected request: ${url}`);
		return response;
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

function base64urlJson(value: unknown): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function sidOf(hex: string): string {
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function grantOf(hex: string): { grantId: string; refresh: string } {
	return {
		grantId: sidOf(hex),
		refresh: `kilo_rt_${Buffer.from(hex, "hex").toString("base64url")}${"A".repeat(43)}`,
	};
}

const primary = grantOf("00112233445566778899aabbccddeeff");
const replacement = grantOf("ffeeddccbbaa99887766554433221100");
const refresh = primary.refresh;
const sid = primary.grantId;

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
		client_id: CLIENT_ID,
		exp: Math.floor(Date.now() / 1000) + 600,
		...overrides,
	};
}

function mintResponse(
	overrides: { profile?: string; gateway?: string; refreshToken?: string; grantId?: string } = {},
): Response {
	const grantId = overrides.grantId ?? sid;
	const profile = overrides.profile ?? accessToken(claims({ sid: grantId }));
	const gateway =
		overrides.gateway ??
		accessToken(
			claims({
				aud: "kilo-gateway",
				scope: GATEWAY_SCOPE,
				sid: grantId,
				exp: Math.floor(Date.now() / 1000) + 600,
			}),
		);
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

function writeState(
	directory: string,
	state: {
		version?: number;
		pending: { grantId: string; refresh: string; since: number }[];
		active?: { grantId: string; refresh: string };
		revoke?: { grantId: string; refresh: string }[];
	},
): void {
	const grants = join(directory, GRANT_DIRECTORY);
	mkdirSync(grants, { recursive: true });
	const entries = [
		...state.pending.map((grant) => ({ ...grant, state: "pending" })),
		...(state.active ? [{ ...state.active, state: "active" }] : []),
		...(state.revoke ?? []).map((grant) => ({ ...grant, state: "revoke" })),
	];
	for (const entry of entries) {
		writeFileSync(join(grants, `${entry.grantId}.json`), JSON.stringify({ version: 1, ...entry }));
	}
}

function readState(directory: string): {
	version: number;
	pending: { grantId: string; refresh: string; since: number }[];
	active?: { grantId: string; refresh: string };
	revoke: { grantId: string; refresh: string }[];
} {
	const grants = join(directory, GRANT_DIRECTORY);
	let names: string[];
	try {
		names = readdirSync(grants);
	} catch {
		names = [];
	}
	const entries = names
		.filter((name) => name.endsWith(".json"))
		.flatMap((name) => {
			try {
				return [JSON.parse(readFileSync(join(grants, name), "utf8"))];
			} catch {
				return [];
			}
		});
	const active = entries.find((entry) => entry.state === "active");
	return {
		version: 1,
		pending: entries
			.filter((entry) => entry.state === "pending")
			.map(({ grantId, refresh, since }) => ({ grantId, refresh, since })),
		active: active ? { grantId: active.grantId, refresh: active.refresh } : undefined,
		revoke: entries.filter((entry) => entry.state === "revoke").map(({ grantId, refresh }) => ({ grantId, refresh })),
	};
}

afterEach(() => {
	for (const restore of restoreTTY.splice(0).reverse()) restore();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	for (const directory of temporaryDirectories.splice(0)) {
		try {
			chmodSync(directory, 0o700);
		} catch {
			// The directory already allows writes.
		}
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

	test.each([
		["~", homedir()],
		["~/custom", join(homedir(), "custom")],
	])("expands %s like Pi", (configured, expected) => {
		vi.stubEnv("PI_CODING_AGENT_DIR", configured);

		expect(getAgentDir()).toBe(expected);
	});

	test("accepts a file URL like Pi", () => {
		const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
		temporaryDirectories.push(directory);
		vi.stubEnv("PI_CODING_AGENT_DIR", pathToFileURL(directory).href);

		expect(getAgentDir()).toBe(directory);
	});

	test("reads auth.json through a file URL override", () => {
		const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
		temporaryDirectories.push(directory);
		vi.stubEnv("PI_CODING_AGENT_DIR", pathToFileURL(directory).href);
		writeFileSync(join(directory, "auth.json"), JSON.stringify({ kilo: storedCredential() }));

		expect(readStoredKiloCredentials()?.refresh).toBe(refresh);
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
			"legacy device-auth token",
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

describe("kiloApiKey", () => {
	test("returns the gateway token of a UTS credential", () => {
		const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
		temporaryDirectories.push(directory);
		vi.stubEnv("PI_CODING_AGENT_DIR", directory);
		vi.stubGlobal("fetch", vi.fn<typeof fetch>());

		expect(kiloApiKey(storedCredential())).toBe("gateway-token");
	});

	test("refuses a legacy device-auth credential", () => {
		const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
		temporaryDirectories.push(directory);
		vi.stubEnv("PI_CODING_AGENT_DIR", directory);
		vi.stubGlobal("fetch", vi.fn<typeof fetch>());

		expect(() => kiloApiKey({ refresh: "legacy", access: "legacy", expires: Date.now() + 365 * 86_400_000 })).toThrow(
			"Kilo sign-in uses an outdated credential. Run /login kilo to sign in again.",
		);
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
			kind: "api-key",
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
			kind: "uts",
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
		const body = formBody(fetchMock.mock.calls[0]?.[1]);
		expect(body.get("grant_type")).toBe("refresh_token");
		expect(body.get("refresh_token")).toBe(refresh);
		expect(body.get("client_id")).toBe(CLIENT_ID);
	});

	test("keeps a still-valid pair when a transient refresh fails", async () => {
		withStoredCredential({
			expires: Date.now() + 30_000,
			access: "transient-gateway-token",
			apiAccess: "transient-profile-token",
		});
		fetchSequence([
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
		]);
		vi.useFakeTimers();
		vi.spyOn(console, "warn").mockImplementation(() => undefined);

		const promise = getKiloAccess();
		await vi.advanceTimersByTimeAsync(3000);
		await expect(promise).resolves.toEqual({
			apiToken: "transient-profile-token",
			gatewayToken: "transient-gateway-token",
			organizationId: undefined,
			kind: "uts",
		});
	});

	test("never serves an expired pair after a transient refresh failure", async () => {
		withStoredCredential({ expires: Date.now() - 1_000 });
		fetchSequence([
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
		]);
		vi.useFakeTimers();
		vi.spyOn(console, "warn").mockImplementation(() => undefined);

		const promise = getKiloAccess();
		await vi.advanceTimersByTimeAsync(3000);
		await expect(promise).resolves.toBeUndefined();
	});

	test("reports a terminal refusal without serving the stored pair", async () => {
		withStoredCredential({ expires: Date.now() - 1_000 });
		fetchSequence([oauthError("invalid_grant")]);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);

		await expect(getKiloAccess()).resolves.toBeUndefined();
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

	test("honors Retry-After beyond the default backoff", async () => {
		vi.useFakeTimers();
		const credentials = storedCredential({ expires: 0 });
		const fetchMock = fetchSequence([
			oauthError("temporarily_unavailable", 503, { "Retry-After": "3" }),
			mintResponse(),
		]);

		const promise = refreshKiloToken(credentials);
		await vi.advanceTimersByTimeAsync(2999);
		expect(fetchMock).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);

		await expect(promise).resolves.toMatchObject({ refresh });
	});

	test("recovers when a retry succeeds", async () => {
		vi.useFakeTimers();
		const credentials = storedCredential({ expires: 0 });
		fetchSequence([oauthError("temporarily_unavailable", 503), mintResponse()]);

		const promise = refreshKiloToken(credentials);
		await vi.advanceTimersByTimeAsync(1000);

		await expect(promise).resolves.toMatchObject({ refresh });
	});

	test("retries a token response body that times out", async () => {
		vi.useFakeTimers();
		const credentials = storedCredential({ expires: 0 });
		const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
		const response = {
			ok: true,
			status: 200,
			json: async () => {
				throw timeout;
			},
		} as unknown as Response;
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
		vi.stubGlobal("fetch", fetchMock);

		const promise = refreshKiloToken(credentials);
		const rejection = expect(promise).rejects.toThrow("Kilo sign-in is temporarily unavailable. Please try again.");
		await vi.advanceTimersByTimeAsync(3000);
		await rejection;
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	test("stops without retrying when Pi aborts the refresh", async () => {
		const credentials = storedCredential({ expires: 0 });
		const controller = new AbortController();
		controller.abort();
		let observed: AbortSignal | null | undefined;
		const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
			observed = init?.signal;
			throw new Error("aborted");
		});
		vi.stubGlobal("fetch", fetchMock);

		await expect(refreshKiloToken(credentials, controller.signal)).rejects.toThrow("aborted");
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(observed?.aborted).toBe(true);
	});
});

describe("browser PKCE sign-in", () => {
	let directory: string;
	let controller: AbortController;

	beforeEach(() => {
		localDesktop();
		vi.stubEnv("KILO_ORG_ID", "configured-team");
		vi.stubEnv("KILOCODE_ORGANIZATION_ID", undefined);
		directory = withAuthFile("{}");
		controller = new AbortController();
	});

	afterEach(() => controller.abort());

	test("opens a real loopback, uses S256 and matching DPoP, and mints without an org", async () => {
		vi.stubEnv("DISPLAY", undefined);
		vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
		const fetchMock = browserFetch([mintResponse(), profileResponse()]);
		const { login, authorize, callbacks } = browserAttempt(controller.signal);
		const url = await authorize;
		const redirect = callbackUrl(url);
		expect(url.origin + url.pathname).toBe(`${UTS_ISSUER}/authorize`);
		expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("scope")).toBe(`${PROFILE_SCOPE} ${GATEWAY_SCOPE}`);
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.has("org")).toBe(false);
		expect(redirect.hostname).toBe("127.0.0.1");
		expect(redirect.pathname).toBe("/callback");
		expect(redirect.port).toMatch(/^[1-9]\d+$/u);
		expect(fetchMock).not.toHaveBeenCalled();

		const result = await browse(redirect);
		const credentials = await login;
		expect(result.status).toBe(200);
		expect(result.html).toContain("Return to Pi to finish signing in");
		expect(result.html).not.toContain("synthetic-code");
		expect(result.headers).toMatchObject({
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
			"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
		});
		expect(callbacks.onDeviceCode).not.toHaveBeenCalled();
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${UTS_ISSUER}/token`, `${KILO_API_BASE}/api/profile`]);
		const init = fetchMock.mock.calls[0]?.[1];
		expect(init?.redirect).toBe("manual");
		const body = formBody(init);
		const verifier = body.get("code_verifier") ?? "";
		expect(Object.fromEntries(body)).toEqual({
			grant_type: "authorization_code",
			client_id: CLIENT_ID,
			code: "synthetic-code",
			code_verifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
			redirect_uri: url.searchParams.get("redirect_uri"),
		});
		expect(url.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/u);
		expect(url.searchParams.get("state")).not.toBe(verifier);
		expect(url.searchParams.get("code_challenge")).toBe(createHash("sha256").update(verifier).digest("base64url"));

		const [header, payload, signature] = (new Headers(init?.headers).get("DPoP") ?? "").split(".");
		const { alg, jwk } = JSON.parse(Buffer.from(header ?? "", "base64url").toString("utf8"));
		const { crv, kty, x, y } = jwk;
		expect(alg).toBe("ES256");
		expect(url.searchParams.get("dpop_jkt")).toBe(
			createHash("sha256").update(JSON.stringify({ crv, kty, x, y })).digest("base64url"),
		);
		expect(
			verify(
				"sha256",
				Buffer.from(`${header}.${payload}`),
				{ key: createPublicKey({ format: "jwk", key: jwk }), dsaEncoding: "ieee-p1363" },
				Buffer.from(signature ?? "", "base64url"),
			),
		).toBe(true);
		expect(credentials.refresh).toBe(refresh);
		await expect(browse(redirect)).rejects.toMatchObject({ code: "ECONNREFUSED" });
	});

	test("rejects wrong or repeated issuer and state without consuming the callback", async () => {
		const fetchMock = browserFetch([mintResponse(), profileResponse()]);
		const { login, authorize } = browserAttempt(controller.signal);
		const good = callbackUrl(await authorize);
		for (const [parameter, value] of [
			["iss", "https://unrelated.example"],
			["state", "X".repeat(43)],
		]) {
			const wrong = new URL(good);
			wrong.searchParams.set(parameter ?? "", value ?? "");
			expect((await browse(wrong)).status).toBe(400);
			const repeated = new URL(good);
			repeated.searchParams.append(parameter ?? "", good.searchParams.get(parameter ?? "") ?? "");
			expect((await browse(repeated)).status).toBe(400);
		}
		expect(fetchMock).not.toHaveBeenCalled();
		expect((await browse(good)).status).toBe(200);
		await expect(login).resolves.toMatchObject({ refresh });
	});

	test("ignores other paths, incorrect hosts, non-GET and ambiguous parameters", async () => {
		const fetchMock = browserFetch([mintResponse(), profileResponse()]);
		const { login, authorize } = browserAttempt(controller.signal);
		const good = callbackUrl(await authorize);
		expect((await browse(new URL("/favicon.ico", good))).status).toBe(404);
		expect((await browse(good, { headers: { Host: `localhost:${good.port}` } })).status).toBe(400);
		expect((await browse(good, { method: "POST" })).status).toBe(400);
		const badEncoding = new URL(good);
		badEncoding.search = badEncoding.search.replace("synthetic-code", "%broken");
		expect((await browse(badEncoding)).status).toBe(400);
		for (const [parameter, value] of [
			["error", "do-not-reflect-this"],
			["code", "do-not-reflect-this"],
		]) {
			const ambiguous = new URL(good);
			ambiguous.searchParams.append(parameter ?? "", value ?? "");
			const { status, html } = await browse(ambiguous);
			expect(status).toBe(400);
			expect(html).not.toContain("do-not-reflect-this");
		}
		expect(fetchMock).not.toHaveBeenCalled();
		expect((await browse(good)).status).toBe(200);
		await expect(login).resolves.toMatchObject({ refresh });
	});

	test("responds to a concurrent duplicate without exchanging the code twice", async () => {
		const redeeming = Promise.withResolvers<void>();
		const token = Promise.withResolvers<Response>();
		const fetchMock = browserFetch([profileResponse()]);
		fetchMock.mockImplementationOnce(() => {
			redeeming.resolve();
			return token.promise;
		});
		const { login, authorize } = browserAttempt(controller.signal);
		const good = callbackUrl(await authorize);
		const first = browse(good);
		void first.catch(() => undefined);
		await redeeming.promise;
		try {
			const duplicate = await browse(good);
			expect(duplicate.status).toBe(200);
			expect(duplicate.html).toContain("Return to Pi to check your sign-in.");
			expect(fetchMock).toHaveBeenCalledOnce();
		} finally {
			token.resolve(mintResponse());
		}
		expect((await first).status).toBe(200);
		await expect(login).resolves.toMatchObject({ refresh });
	});

	test("reports issuer denial without a token exchange or device fallback", async () => {
		const fetchMock = browserFetch([]);
		const { login, authorize } = browserAttempt(controller.signal);
		const rejected = expect(login).rejects.toThrow("Authorization denied by user.");
		const denied = callbackUrl(await authorize);
		denied.searchParams.delete("code");
		denied.searchParams.set("error", "access_denied");
		expect((await browse(denied)).status).toBe(400);
		await rejected;
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test("closes the listener on cancellation before callback", async () => {
		const fetchMock = browserFetch([]);
		const { login, authorize } = browserAttempt(controller.signal);
		const url = callbackUrl(await authorize);
		controller.abort();
		await expect(login).rejects.toThrow("Login cancelled");
		await expect(browse(url)).rejects.toMatchObject({ code: "ECONNREFUSED" });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test("times out a waiting listener after ten minutes", async () => {
		vi.useFakeTimers();
		const fetchMock = browserFetch([]);
		const { login, authorize } = browserAttempt(controller.signal);
		const url = callbackUrl(await authorize);
		const rejected = expect(login).rejects.toThrow("Authentication timed out. Please try again.");
		await vi.advanceTimersByTimeAsync(600_000);
		await rejected;
		await expect(browse(url)).rejects.toMatchObject({ code: "ECONNREFUSED" });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test("retries explicit 503 temporarily_unavailable twice with Retry-After and fresh proofs", async () => {
		vi.useFakeTimers();
		const firstPost = Promise.withResolvers<void>();
		const fetchMock = browserFetch([oauthError("temporarily_unavailable", 503), mintResponse(), profileResponse()]);
		fetchMock.mockImplementationOnce(async () => {
			firstPost.resolve();
			return oauthError("temporarily_unavailable", 503, { "Retry-After": "3" });
		});
		const { login, authorize } = browserAttempt(controller.signal);
		const page = browse(callbackUrl(await authorize));
		void page.catch(() => undefined);
		await firstPost.promise;
		await vi.advanceTimersByTimeAsync(2999);
		expect(fetchMock).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(2000);
		expect((await page).status).toBe(200);
		await expect(login).resolves.toMatchObject({ refresh });
		const proofs = fetchMock.mock.calls.slice(0, 3).map(([, init]) => {
			const payload = new Headers(init?.headers).get("DPoP")?.split(".")[1] ?? "";
			return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).jti;
		});
		expect(new Set(proofs).size).toBe(3);
	});

	test("stops exchanging the browser code after two transient retries", async () => {
		vi.useFakeTimers();
		const firstPost = Promise.withResolvers<void>();
		const fetchMock = browserFetch([
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
			mintResponse(),
			profileResponse(),
		]);
		fetchMock.mockImplementationOnce(async () => {
			firstPost.resolve();
			return oauthError("temporarily_unavailable", 503);
		});
		const { login, authorize } = browserAttempt(controller.signal);
		const page = browse(callbackUrl(await authorize));
		void page.catch(() => undefined);
		await firstPost.promise;
		await vi.advanceTimersByTimeAsync(10_000);
		expect((await page).status).toBe(400);
		await expect(login).rejects.toThrow("HTTP 503, temporarily_unavailable");
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	test.each([
		[503, "server_error", "1"],
		[500, "temporarily_unavailable", "1"],
		[503, "temporarily_unavailable", "45"],
	])("does not retry HTTP %i with %s and Retry-After %s", async (status, error, retryAfter) => {
		vi.useFakeTimers();
		const firstPost = Promise.withResolvers<void>();
		const fetchMock = browserFetch([mintResponse(), profileResponse()]);
		fetchMock.mockImplementationOnce(async () => {
			firstPost.resolve();
			return oauthError(error, status, { "Retry-After": retryAfter });
		});
		const { login, authorize } = browserAttempt(controller.signal);
		const rejected = expect(login).rejects.toThrow(`HTTP ${status}, ${error}`);
		void rejected.catch(() => undefined);
		const page = browse(callbackUrl(await authorize));
		void page.catch(() => undefined);
		await firstPost.promise;
		await vi.advanceTimersByTimeAsync(45_000);
		expect((await page).status).toBe(400);
		await rejected;
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	test.each([
		["response", "malformed"],
		["delay", "valid"],
		["delay", "invalid_grant"],
		["response", "outside deadline"],
	])("recovers a cancelled browser exchange during the %s with recovery result %s", async (when, result) => {
		vi.useFakeTimers();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const firstPost = Promise.withResolvers<void>();
		const recovered =
			result === "valid"
				? mintResponse()
				: result === "malformed"
					? Response.json({ refresh_token: refresh, access_token: "invalid" })
					: oauthError("invalid_grant");
		const revokes = result === "valid" || result === "malformed";
		const fetchMock = browserFetch(revokes ? [recovered, new Response(null, { status: 200 })] : [recovered]);
		fetchMock.mockImplementationOnce(async () => {
			firstPost.resolve();
			if (when === "response") controller.abort();
			return oauthError("temporarily_unavailable", 503, {
				"Retry-After": result === "outside deadline" ? "45" : "3",
			});
		});
		const { login, authorize } = browserAttempt(controller.signal);
		const rejected = expect(login).rejects.toThrow("Login cancelled");
		void rejected.catch(() => undefined);
		const page = browse(callbackUrl(await authorize));
		void page.catch(() => undefined);
		await firstPost.promise;
		const elapsed = when === "delay" ? 500 : 0;
		await vi.advanceTimersByTimeAsync(elapsed);
		if (when === "delay") controller.abort();
		expect((await page).status).toBe(400);
		await rejected;
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(readState(directory).pending).toEqual([]);

		await vi.advanceTimersByTimeAsync(2999 - elapsed);
		expect(fetchMock).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		if (result !== "outside deadline") {
			const [, first] = fetchMock.mock.calls[0] ?? [];
			const [url, retry] = fetchMock.mock.calls[1] ?? [];
			expect(url).toBe(`${UTS_ISSUER}/token`);
			expect(formBody(retry).toString()).toBe(formBody(first).toString());
			expect(retry?.signal?.aborted).toBe(false);
			const [originalKey, originalClaim] = new Headers(first?.headers).get("DPoP")?.split(".") ?? [];
			const [retryKey, retryClaim] = new Headers(retry?.headers).get("DPoP")?.split(".") ?? [];
			expect(retryKey).toBe(originalKey);
			expect(retryClaim).not.toBe(originalClaim);
		}
		await vi.advanceTimersByTimeAsync(45_000);
		await reconcileKiloGrants({ force: true });
		const requests =
			result === "outside deadline" ? ["/token"] : revokes ? ["/token", "/token", "/revoke"] : ["/token", "/token"];
		expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(requests);
		if (revokes) expect(formBody(fetchMock.mock.calls[2]?.[1]).get("token")).toBe(refresh);
		expect(readState(directory).revoke).toEqual([]);
		expect(warn).not.toHaveBeenCalled();
	});

	test.each([
		["confirms revocation", "7", 3],
		["stops at the deadline", "44", 2],
		["stops after the remaining budget", "7", 3],
	])("cancelled browser recovery %s on repeated 503s", async (scenario, retryAfter, tokenPosts) => {
		vi.useFakeTimers();
		const accepted = Promise.withResolvers<void>();
		const transient = () => oauthError("temporarily_unavailable", 503, { "Retry-After": retryAfter });
		const revokes = scenario === "confirms revocation";
		const fetchMock = browserFetch([
			transient(),
			revokes ? mintResponse() : transient(),
			new Response(null, { status: 200 }),
		]);
		fetchMock.mockImplementationOnce(async () => {
			accepted.resolve();
			controller.abort();
			return oauthError("temporarily_unavailable", 503);
		});
		const { login, authorize } = browserAttempt(controller.signal);
		const page = browse(callbackUrl(await authorize));
		void page.catch(() => undefined);
		await accepted.promise;
		await expect(login).rejects.toThrow("Login cancelled");
		expect((await page).status).toBe(400);
		expect(fetchMock).toHaveBeenCalledOnce();

		await vi.advanceTimersByTimeAsync(7999);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(45_000);
		await reconcileKiloGrants({ force: true, local: true });
		const posts = fetchMock.mock.calls.filter(([url]) => url === `${UTS_ISSUER}/token`);
		expect(posts).toHaveLength(tokenPosts);
		const revoke = fetchMock.mock.calls[tokenPosts];
		if (revokes) {
			expect(revoke?.[0]).toBe(`${UTS_ISSUER}/revoke`);
			expect(formBody(revoke?.[1]).get("token")).toBe(refresh);
		} else {
			expect(revoke).toBeUndefined();
		}
	});

	test("local reconciliation waits for cancelled recovery to journal and revoke", async () => {
		vi.useFakeTimers();
		const recovering = Promise.withResolvers<Response>();
		const revoking = Promise.withResolvers<Response>();
		const fetchMock = browserFetch([]);
		fetchMock
			.mockImplementationOnce(async () => {
				controller.abort();
				return oauthError("temporarily_unavailable", 503);
			})
			.mockImplementationOnce(() => recovering.promise)
			.mockImplementationOnce(() => revoking.promise);
		const { login, authorize } = browserAttempt(controller.signal);
		expect((await browse(callbackUrl(await authorize))).status).toBe(400);
		await expect(login).rejects.toThrow("Login cancelled");

		let finished = false;
		const shutdown = reconcileKiloGrants({ force: true, local: true }).then(() => {
			finished = true;
		});
		try {
			await vi.advanceTimersByTimeAsync(1000);
			expect(fetchMock.mock.calls[1]?.[0]).toBe(`${UTS_ISSUER}/token`);
			expect(finished).toBe(false);
			recovering.resolve(mintResponse());
			await vi.advanceTimersByTimeAsync(0);
			expect(readState(directory).revoke).toEqual([primary]);
			expect(fetchMock.mock.calls[2]?.[0]).toBe(`${UTS_ISSUER}/revoke`);
			expect(finished).toBe(false);
		} finally {
			recovering.resolve(mintResponse());
			revoking.resolve(new Response(null, { status: 200 }));
			await shutdown;
			await reconcileKiloGrants({ force: true, local: true });
		}
		expect(readState(directory).revoke).toEqual([]);
	});

	test("local shutdown re-references an idle cancelled recovery timer", async () => {
		let scheduled: ReturnType<typeof setTimeout> | undefined;
		const realSetTimeout = globalThis.setTimeout;
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			fn: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		) => {
			const timer = realSetTimeout(fn, delay === 1000 ? 30 : delay, ...args);
			if (delay === 1000) scheduled = timer;
			return timer;
		}) as typeof setTimeout);
		const fetchMock = browserFetch([]);
		fetchMock
			.mockImplementationOnce(async () => {
				controller.abort();
				return oauthError("temporarily_unavailable", 503);
			})
			.mockResolvedValueOnce(mintResponse())
			.mockResolvedValueOnce(new Response(null, { status: 200 }));
		try {
			const { login, authorize } = browserAttempt(controller.signal);
			expect((await browse(callbackUrl(await authorize))).status).toBe(400);
			await expect(login).rejects.toThrow("Login cancelled");
			expect(scheduled?.hasRef()).toBe(false);

			const shutdown = reconcileKiloGrants({ force: true, local: true });
			expect(scheduled?.hasRef()).toBe(true);
			await shutdown;
			expect(readState(directory).revoke).toEqual([]);
		} finally {
			setTimeoutSpy.mockRestore();
		}
	});

	test.each([
		["browser", "valid"],
		["browser", "malformed"],
		["device", "valid"],
		["device", "malformed"],
	])("revokes a refresh from a %s %s body delivered after cancellation", async (mode, kind) => {
		if (mode === "device") {
			vi.useFakeTimers();
			vi.stubEnv("KILO_DEVICE_AUTH", "1");
		}
		const revokeResponse = new Response(null, { status: 200 });
		const fetchMock = mode === "browser" ? browserFetch([revokeResponse]) : fetchSequence([deviceResponse()]);
		const bodyStarted = Promise.withResolvers<void>();
		const deliver = Promise.withResolvers<void>();
		const payload: unknown =
			kind === "valid" ? await mintResponse().json() : { refresh_token: refresh, access_token: "invalid" };
		fetchMock.mockImplementationOnce(async (_url, init) => {
			const signal = init?.signal;
			const body = new ReadableStream<Uint8Array>(
				{
					async pull(stream) {
						const abort = () => stream.error(signal?.reason);
						signal?.addEventListener("abort", abort, { once: true });
						bodyStarted.resolve();
						await deliver.promise;
						signal?.removeEventListener("abort", abort);
						if (signal?.aborted) return;
						stream.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
						stream.close();
					},
				},
				{ highWaterMark: 0 },
			);
			return new Response(body);
		});
		if (mode === "device") fetchMock.mockResolvedValueOnce(revokeResponse);
		const browser = mode === "browser" ? browserAttempt(controller.signal) : undefined;
		const login = browser?.login ?? loginKilo(loginCallbacks({ signal: controller.signal }));
		const rejected = expect(login).rejects.toThrow("Login cancelled");
		void rejected.catch(() => undefined);
		const page = browser && browse(callbackUrl(await browser.authorize));
		void page?.catch(() => undefined);
		if (!browser) await vi.advanceTimersByTimeAsync(5000);
		await bodyStarted.promise;
		controller.abort();
		deliver.resolve();
		if (page) expect((await page).status).toBe(400);
		await rejected;
		await reconcileKiloGrants({ force: true });

		const revoke = fetchMock.mock.calls[browser ? 1 : 2];
		expect(revoke?.[0]).toBe(`${UTS_ISSUER}/revoke`);
		expect(formBody(revoke?.[1]).get("token")).toBe(refresh);
		expect(revoke?.[1]?.signal?.aborted).toBe(false);
		expect(readState(directory).pending).toEqual([]);
		expect(readState(directory).revoke).toEqual([]);
	});

	test("rejects an org-bound mint and revokes its delivered refresh", async () => {
		const fetchMock = browserFetch([
			mintResponse({ profile: accessToken(claims({ org: "team" })) }),
			new Response(null, { status: 200 }),
		]);
		const { login, authorize } = browserAttempt(controller.signal);
		const rejected = expect(login).rejects.toThrow("invalid sign-in response");
		expect((await browse(callbackUrl(await authorize))).status).toBe(400);
		await rejected;
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${UTS_ISSUER}/token`, `${UTS_ISSUER}/revoke`]);
		expect(readState(directory).pending).toEqual([]);
	});
});

describe("sign-in mode selection", () => {
	beforeEach(() => localDesktop());

	test.each([
		["explicit 1", () => vi.stubEnv("KILO_DEVICE_AUTH", "1")],
		["explicit true", () => vi.stubEnv("KILO_DEVICE_AUTH", "true")],
		["CI", () => vi.stubEnv("CI", "")],
		["SSH_CONNECTION", () => vi.stubEnv("SSH_CONNECTION", "1")],
		["SSH_CLIENT", () => vi.stubEnv("SSH_CLIENT", "1")],
		["SSH_TTY", () => vi.stubEnv("SSH_TTY", "1")],
		["piped stdin", () => setTTY(process.stdin, false)],
		["piped stdout", () => setTTY(process.stdout, false)],
	])("uses a device code without opening a browser or listener on %s", async (_condition, configure) => {
		configure();
		const listen = vi.spyOn(Server.prototype, "listen");
		vi.useFakeTimers();
		withAuthFile("{}");
		const fetchMock = fetchSequence([deviceResponse(), mintResponse(), profileResponse()]);
		const callbacks = loginCallbacks();

		const login = loginKilo(callbacks);
		await vi.advanceTimersByTimeAsync(5000);

		await expect(login).resolves.toMatchObject({ refresh });
		expect(fetchMock.mock.calls[0]?.[0]).toBe(`${UTS_ISSUER}/device_authorization`);
		expect(callbacks.onDeviceCode).toHaveBeenCalledOnce();
		expect(callbacks.onAuth).not.toHaveBeenCalled();
		expect(listen).not.toHaveBeenCalled();
	});

	test.runIf(process.platform === "linux")("uses a device code on Linux without a display", async () => {
		vi.stubEnv("DISPLAY", undefined);
		vi.stubEnv("WAYLAND_DISPLAY", undefined);
		const listen = vi.spyOn(Server.prototype, "listen");
		vi.useFakeTimers();
		withAuthFile("{}");
		fetchSequence([deviceResponse(), mintResponse(), profileResponse()]);
		const callbacks = loginCallbacks();

		const login = loginKilo(callbacks);
		await vi.advanceTimersByTimeAsync(5000);

		await expect(login).resolves.toMatchObject({ refresh });
		expect(callbacks.onDeviceCode).toHaveBeenCalledOnce();
		expect(callbacks.onAuth).not.toHaveBeenCalled();
		expect(listen).not.toHaveBeenCalled();
	});

	test("falls back silently if binding the browser listener fails", async () => {
		vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server) {
			queueMicrotask(() => this.emit("error", Object.assign(new Error("unavailable"), { code: "EADDRNOTAVAIL" })));
			return this;
		});
		vi.useFakeTimers();
		withAuthFile("{}");
		const fetchMock = fetchSequence([deviceResponse(), mintResponse(), profileResponse()]);
		const callbacks = loginCallbacks();

		const login = loginKilo(callbacks);
		await vi.advanceTimersByTimeAsync(5000);

		await expect(login).resolves.toMatchObject({ refresh });
		expect(fetchMock.mock.calls[0]?.[0]).toBe(`${UTS_ISSUER}/device_authorization`);
		expect(callbacks.onDeviceCode).toHaveBeenCalledOnce();
		expect(callbacks.onAuth).not.toHaveBeenCalled();
	});
});

describe("Pi catalog handoff", () => {
	let shutdown: (() => Promise<void>) | undefined;
	const startupModel = {
		id: "old/model",
		name: "Old account model",
		context_length: 10_000,
		pricing: { prompt: "0", completion: "0" },
	};
	const registeredModel: Model<Api> = {
		id: startupModel.id,
		name: startupModel.name,
		api: "openai-responses",
		provider: "kilo",
		baseUrl: KILO_GATEWAY_BASE,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};

	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubEnv("KILO_DEVICE_AUTH", "1");
		vi.stubEnv("KILO_API_KEY", undefined);
	});

	afterEach(async () => {
		const stop = shutdown;
		shutdown = undefined;
		await stop?.();
	});

	async function loadProvider() {
		type Config = Parameters<KiloExtensionApi["registerProvider"]>[1];
		const registerProvider = vi.fn<(_provider: unknown, config?: Config) => void>();
		const on = vi.fn();
		await kiloExtension({ registerProvider, getThinkingLevel: vi.fn(), on, registerCommand: vi.fn() });
		const handler = on.mock.calls.find(([event]) => event === "session_shutdown")?.[1];
		if (!handler) throw new Error("Missing session shutdown handler");
		const result = vi.mocked(watch).mock.results.at(-1);
		if (result?.type !== "return") throw new Error("Missing native credential watcher");
		const close = vi.spyOn(result.value, "close");
		shutdown = async () => {
			await handler({ type: "session_shutdown" }, { mode: "print" });
			expect(close).toHaveBeenCalledOnce();
		};
		const config = registerProvider.mock.calls[0]?.[1];
		if (!config?.oauth) throw new Error("Missing registered Kilo OAuth provider");
		return config.oauth;
	}

	test.each(["outage", "cancellation"])("handles a post-login catalog %s", async (scenario) => {
		const directory = withAuthFile("{}");
		const controller = new AbortController();
		const fetched = Promise.withResolvers<AbortSignal | null | undefined>();
		const catalog = Promise.withResolvers<Response>();
		const fetchMock = fetchSequence([
			Response.json({ data: [] }),
			deviceResponse(),
			mintResponse(),
			profileResponse(),
		]);
		fetchMock
			.mockImplementationOnce(async (_url, init) => {
				const signal = init?.signal;
				signal?.addEventListener("abort", () => catalog.reject(signal.reason), { once: true });
				fetched.resolve(signal);
				return catalog.promise;
			})
			.mockResolvedValueOnce(new Response(null, { status: 200 }));
		const oauth = await loadProvider();
		const login = oauth.login(loginCallbacks({ signal: controller.signal }));
		const result =
			scenario === "outage"
				? expect(login).resolves.toMatchObject({ refresh })
				: expect(login).rejects.toThrow("Login cancelled");
		await vi.advanceTimersByTimeAsync(5000);
		const signal = await fetched.promise;
		expect(fetchMock.mock.calls[4]?.[0]).toBe(`${KILO_GATEWAY_BASE}/models`);
		expect(readState(directory).pending).toEqual([{ refresh, grantId: sid, since: expect.any(Number) }]);

		if (scenario === "cancellation") controller.abort();
		catalog.resolve(new Response(null, { status: 503 }));
		await result;
		expect(signal?.aborted).toBe(scenario === "cancellation");
		if (scenario === "cancellation") {
			expect(readState(directory).pending).toEqual([]);
			expect(fetchMock.mock.calls[5]?.[0]).toBe(`${UTS_ISSUER}/revoke`);
		} else {
			expect(readState(directory).pending).toEqual([{ refresh, grantId: sid, since: expect.any(Number) }]);
			expect(fetchMock).toHaveBeenCalledTimes(5);
			writeFileSync(join(directory, "auth.json"), JSON.stringify({ kilo: { type: "oauth", ...(await login) } }));
		}
	});

	test.each([
		["new-team", { "X-KiloCode-OrganizationId": "new-team" }],
		["personal", undefined],
	])("stamps %s billing onto cached startup models after a catalog outage", async (choice, headers) => {
		const directory = withStoredCredential({ refresh: replacement.refresh, accountId: "old-team" });
		const fetchMock = fetchSequence([
			Response.json({ data: [startupModel] }),
			deviceResponse(),
			mintResponse(),
			Response.json({ organizations: [{ id: "new-team", name: "New team" }] }),
			new Response(null, { status: 503 }),
			new Response(null, { status: 200 }),
		]);
		const oauth = await loadProvider();
		const login = oauth.login(loginCallbacks({ onSelect: vi.fn().mockResolvedValue(choice) }));
		await vi.advanceTimersByTimeAsync(5000);
		const credentials = await login;
		writeFileSync(join(directory, "auth.json"), JSON.stringify({ kilo: { ...credentials, type: "oauth" } }));

		const template = {
			...registeredModel,
			id: "free/fallback",
			headers: { "X-KiloCode-OrganizationId": "old-team" },
		};
		const other = { ...registeredModel, provider: "other", headers: { "X-Other": "keep" } };
		expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ "X-KiloCode-OrganizationId": "old-team" });
		const models = oauth.modifyModels?.([template, other], credentials);
		expect(models).toEqual([other, expect.objectContaining({ id: startupModel.id, headers })]);
	});

	test("keeps the previous account catalog when recording the handoff fails", async () => {
		const previous = storedCredential({ refresh: replacement.refresh, accountId: "old-team" });
		const directory = withAuthFile(JSON.stringify({ kilo: previous }));
		writeState(directory, { pending: [], active: replacement });
		const oldGrant = join(directory, GRANT_DIRECTORY, `${replacement.grantId}.json`);
		const fetchMock = fetchSequence([
			Response.json({ data: [startupModel] }),
			deviceResponse(),
			mintResponse(),
			Response.json({ organizations: [{ id: "new-team", name: "New team" }] }),
		]);
		fetchMock
			.mockImplementationOnce(async () => {
				renameSync(oldGrant, `${oldGrant}.held`);
				mkdirSync(oldGrant);
				return Response.json({ data: [{ ...startupModel, id: "new/model" }] });
			})
			.mockResolvedValueOnce(new Response(null, { status: 200 }));
		const oauth = await loadProvider();
		const login = oauth.login(loginCallbacks({ onSelect: vi.fn().mockResolvedValue("new-team") }));
		const rejected = expect(login).rejects.toThrow("Kilo sign-in could not be recorded.");
		void rejected.catch(() => undefined);
		try {
			await vi.advanceTimersByTimeAsync(5000);
			await rejected;
			expect(fetchMock.mock.calls[4]?.[1]?.headers).toMatchObject({ "X-KiloCode-OrganizationId": "new-team" });
			expect(fetchMock.mock.calls[5]?.[0]).toBe(`${UTS_ISSUER}/revoke`);
			expect(readStoredKiloCredentials()?.accountId).toBe("old-team");
			const models = oauth.modifyModels?.([registeredModel], previous);
			expect(models).toMatchObject([{ id: "old/model", headers: { "X-KiloCode-OrganizationId": "old-team" } }]);
		} finally {
			if (existsSync(`${oldGrant}.held`)) {
				rmSync(oldGrant, { recursive: true });
				renameSync(`${oldGrant}.held`, oldGrant);
			}
		}
	});
});

describe("device-code sign-in", () => {
	beforeEach(() => vi.stubEnv("KILO_DEVICE_AUTH", "1"));

	test("runs the UTS device grant and records the pending grant", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile(JSON.stringify({}));
		const fetchMock = fetchSequence([deviceResponse(), mintResponse(), profileResponse()]);
		const onDeviceCode = vi.fn();
		const onAuth = vi.fn();
		const onProgress = vi.fn();

		const promise = loginKilo(loginCallbacks({ onDeviceCode, onAuth, onProgress }));
		await vi.advanceTimersByTimeAsync(5000);
		const credentials = await promise;

		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
			`${UTS_ISSUER}/device_authorization`,
			`${UTS_ISSUER}/token`,
			`${KILO_API_BASE}/api/profile`,
		]);
		const startBody = formBody(fetchMock.mock.calls[0]?.[1]);
		expect(startBody.get("client_id")).toBe(CLIENT_ID);
		expect(startBody.get("scope")).toBe(`${PROFILE_SCOPE} ${GATEWAY_SCOPE}`);
		expect(startBody.has("org")).toBe(false);
		const tokenBody = formBody(fetchMock.mock.calls[1]?.[1]);
		expect(tokenBody.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
		expect(tokenBody.get("device_code")).toBe("device-code");
		expect(tokenBody.get("client_id")).toBe(CLIENT_ID);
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
			["Fetching Kilo profile..."],
		]);
		expect(credentials).toMatchObject({ refresh });
		expect(credentials.access).not.toBe(credentials.apiAccess);
		expect(credentials.expires).toBeGreaterThan(Date.now());

		const state = readState(directory);
		expect(state.pending).toEqual([{ grantId: sid, refresh, since: expect.any(Number) }]);
		expect(state.active).toBeUndefined();
	});

	test("arms the grace timer as soon as a grant is recorded", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile(JSON.stringify({}));
		fetchSequence([deviceResponse(), mintResponse(), profileResponse()]);
		const promise = loginKilo(loginCallbacks());
		await vi.advanceTimersByTimeAsync(5000);
		await promise;
		expect(readState(directory).pending).toHaveLength(1);
		expect(vi.getTimerCount()).toBeGreaterThan(0);

		const revokeFetch = fetchSequence([new Response(null, { status: 200 })]);
		await vi.advanceTimersByTimeAsync(60_001);
		await vi.advanceTimersByTimeAsync(0);

		expect(revokeFetch).toHaveBeenCalledOnce();
		expect(readState(directory).pending).toEqual([]);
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

	test("backs off exponentially across consecutive transient poll failures", async () => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		const fetchMock = fetchSequence([
			deviceResponse(),
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
			mintResponse(),
			profileResponse(),
		]);

		const promise = loginKilo(loginCallbacks());
		await vi.advanceTimersByTimeAsync(5000);
		await vi.advanceTimersByTimeAsync(9999);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchMock).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(19_999);
		expect(fetchMock).toHaveBeenCalledTimes(3);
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

	test("rejects a malformed refresh token", async () => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		const body = await mintResponse().json();
		const malformed = { ...body, refresh_token: "kilo_rt_short" };
		fetchSequence([deviceResponse(), new Response(JSON.stringify(malformed), { status: 200 })]);

		const promise = loginKilo(loginCallbacks());
		const rejection = expect(promise).rejects.toThrow("Kilo returned an invalid sign-in response. Please try again.");
		await vi.advanceTimersByTimeAsync(5000);
		await rejection;
	});

	test("revokes a delivered refresh token when the token envelope is malformed", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile(JSON.stringify({}));
		const malformed = { refresh_token: refresh, refresh_token_expires_in: 100, access_token: "x" };
		const fetchMock = fetchSequence([
			deviceResponse(),
			new Response(JSON.stringify(malformed), { status: 200 }),
			new Response(null, { status: 200 }),
		]);

		const promise = loginKilo(loginCallbacks());
		const rejection = expect(promise).rejects.toThrow("Kilo returned an invalid sign-in response. Please try again.");
		await vi.advanceTimersByTimeAsync(5000);
		await rejection;

		const revokeCall = fetchMock.mock.calls.find(([url]) => url === `${UTS_ISSUER}/revoke`);
		expect(revokeCall).toBeDefined();
		expect(formBody(revokeCall?.[1]).get("token")).toBe(refresh);
		await vi.waitFor(() => expect(readState(directory).revoke).toEqual([]));
	});

	test("revokes a delivered refresh token when its lifetime is missing", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile(JSON.stringify({}));
		const body = await mintResponse().json();
		const withoutLifetime = { ...body, refresh_token_expires_in: undefined };
		const fetchMock = fetchSequence([
			deviceResponse(),
			new Response(JSON.stringify(withoutLifetime), { status: 200 }),
			new Response(null, { status: 200 }),
		]);

		const promise = loginKilo(loginCallbacks());
		const rejection = expect(promise).rejects.toThrow("Kilo did not issue a refresh grant. Please try again.");
		await vi.advanceTimersByTimeAsync(5000);
		await rejection;

		const revokeCall = fetchMock.mock.calls.find(([url]) => url === `${UTS_ISSUER}/revoke`);
		expect(revokeCall).toBeDefined();
		expect(formBody(revokeCall?.[1]).get("token")).toBe(refresh);
		await vi.waitFor(() => expect(readState(directory).revoke).toEqual([]));
	});

	test("rejects a response that omits one audience", async () => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		const response = await mintResponse().json();
		const shortened = { ...response, issued_tokens: response.issued_tokens.slice(0, 1) };
		fetchSequence([
			deviceResponse(),
			new Response(JSON.stringify(shortened), { status: 200 }),
			new Response(null, { status: 200 }),
		]);

		const promise = loginKilo(loginCallbacks());
		const rejection = expect(promise).rejects.toThrow("Kilo returned an invalid sign-in response. Please try again.");
		await vi.advanceTimersByTimeAsync(5000);
		await rejection;
	});

	test("rejects tokens bound to another grant", async () => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		fetchSequence([
			deviceResponse(),
			mintResponse({ refreshToken: replacement.refresh }),
			new Response(null, { status: 200 }),
		]);

		const promise = loginKilo(loginCallbacks());
		const rejection = expect(promise).rejects.toThrow("Kilo returned an invalid sign-in response. Please try again.");
		await vi.advanceTimersByTimeAsync(5000);
		await rejection;
	});

	test("rejects a gateway token whose signed audience is the profile service", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile(JSON.stringify({}));
		const fetchMock = fetchSequence([
			deviceResponse(),
			mintResponse({ gateway: accessToken(claims({ aud: "kilo-api", scope: GATEWAY_SCOPE })) }),
			new Response(null, { status: 200 }),
		]);

		const promise = loginKilo(loginCallbacks());
		const rejection = expect(promise).rejects.toThrow("Kilo returned an invalid sign-in response. Please try again.");
		await vi.advanceTimersByTimeAsync(5000);
		await rejection;

		const revokeCall = fetchMock.mock.calls.find(([url]) => url === `${UTS_ISSUER}/revoke`);
		expect(revokeCall).toBeDefined();
		expect(formBody(revokeCall?.[1]).get("token")).toBe(refresh);
		await vi.waitFor(() => expect(readState(directory).revoke).toEqual([]));
	});

	test("rejects a token that is not a three-part compact JWS", async () => {
		vi.useFakeTimers();
		withAuthFile(JSON.stringify({}));
		fetchSequence([
			deviceResponse(),
			mintResponse({
				gateway: `${base64urlJson({ alg: "ES256" })}.${base64urlJson(
					claims({ aud: "kilo-gateway", scope: GATEWAY_SCOPE }),
				)}`,
			}),
			new Response(null, { status: 200 }),
		]);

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

	test("rejects a redirected credential POST instead of following it", async () => {
		withAuthFile(JSON.stringify({}));
		fetchSequence([new Response(null, { status: 307, headers: { Location: "https://evil.example" } })]);

		await expect(loginKilo(loginCallbacks())).rejects.toThrow("Kilo sign-in was redirected. Please try again.");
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

	test("does not dispatch a device token request after cancellation during the polling interval", async () => {
		vi.useFakeTimers();
		withAuthFile("{}");
		const controller = new AbortController();
		const fetched = fetchSequence([deviceResponse()]);
		const waiting = Promise.withResolvers<void>();
		const login = loginKilo(loginCallbacks({ signal: controller.signal, onDeviceCode: () => waiting.resolve() }));
		const rejected = expect(login).rejects.toThrow("Login cancelled");
		void rejected.catch(() => undefined);
		await waiting.promise;
		await vi.advanceTimersByTimeAsync(4999);
		controller.abort();
		await rejected;
		await vi.advanceTimersByTimeAsync(1);
		expect(fetched.mock.calls.map(([url]) => url)).toEqual([`${UTS_ISSUER}/device_authorization`]);
	});

	test("journals the mint before profile lookup and revokes on profile cancellation", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile("{}");
		const controller = new AbortController();
		const observed = Promise.withResolvers<AbortSignal | null | undefined>();
		const profile = Promise.withResolvers<Response>();
		const fetchMock = fetchSequence([deviceResponse(), mintResponse()]);
		fetchMock
			.mockImplementationOnce(async (_url, init) => {
				const signal = init?.signal;
				signal?.addEventListener("abort", () => profile.reject(signal.reason), { once: true });
				observed.resolve(signal);
				return profile.promise;
			})
			.mockResolvedValueOnce(new Response(null, { status: 200 }));
		const onSelect = vi.fn();
		const prepare = vi.fn();
		const login = loginKilo(loginCallbacks({ signal: controller.signal, onSelect }), prepare);
		const rejected = expect(login).rejects.toThrow("Login cancelled");
		await vi.advanceTimersByTimeAsync(5000);

		const signal = await observed.promise;
		const pending = readState(directory).pending;
		controller.abort();
		profile.resolve(profileResponse());
		await rejected;
		expect(pending).toEqual([{ refresh, grantId: sid, since: Date.now() }]);
		expect(signal?.aborted).toBe(true);
		expect(onSelect).not.toHaveBeenCalled();
		expect(prepare).not.toHaveBeenCalled();
		const revoke = fetchMock.mock.calls[3];
		expect(revoke?.[0]).toBe(`${UTS_ISSUER}/revoke`);
		expect(revoke?.[1]?.signal?.aborted).toBe(false);
		expect(formBody(revoke?.[1]).get("token")).toBe(refresh);
		expect(readState(directory).pending).toEqual([]);
	});

	test("rejects cancellation after journaling revocation, without waiting for the network", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile("{}");
		const controller = new AbortController();
		const picked = Promise.withResolvers<string>();
		const picking = Promise.withResolvers<void>();
		const onSelect = vi.fn(() => {
			picking.resolve();
			return picked.promise;
		});
		const fetchMock = fetchSequence([
			deviceResponse(),
			mintResponse(),
			Response.json({ organizations: [{ id: "team", name: "Team" }] }),
		]);
		const response = Promise.withResolvers<Response>();
		fetchMock.mockImplementationOnce(() => response.promise);
		const login = loginKilo(loginCallbacks({ signal: controller.signal, onSelect }));
		const outcome = login.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(5000);
		await picking.promise;
		const pending = readState(directory).pending;
		controller.abort();

		try {
			expect(pending).toEqual([{ refresh, grantId: sid, since: Date.now() }]);
			const settled = await Promise.race([outcome, vi.advanceTimersByTimeAsync(0).then(() => "still waiting")]);
			expect(settled).toMatchObject({ message: "Login cancelled" });
			expect(fetchMock.mock.calls[3]?.[0]).toBe(`${UTS_ISSUER}/revoke`);
			expect(readState(directory).revoke).toEqual([primary]);
			expect(readState(directory).pending).toEqual([]);
		} finally {
			response.resolve(new Response(null, { status: 200 }));
			await outcome;
			await reconcileKiloGrants({ force: true });
		}
		expect(readState(directory).revoke).toEqual([]);
	});

	test.each(["removed", "revoking", "expired"])("rejects a %s grant after the account picker", async (state) => {
		vi.useFakeTimers();
		const directory = withAuthFile("{}");
		const picking = Promise.withResolvers<void>();
		const picked = Promise.withResolvers<string>();
		const onSelect = () => {
			picking.resolve();
			return picked.promise;
		};
		const fetchMock = fetchSequence([
			deviceResponse(),
			mintResponse(),
			Response.json({ organizations: [{ id: "team", name: "Team" }] }),
			new Response(null, { status: 200 }),
		]);
		const login = loginKilo(loginCallbacks({ onSelect }));
		void login.catch(() => undefined);
		await vi.advanceTimersByTimeAsync(5000);
		await picking.promise;
		const file = join(directory, GRANT_DIRECTORY, `${sid}.json`);
		expect(existsSync(file)).toBe(true);
		if (state === "removed") rmSync(file);
		else if (state === "revoking") writeState(directory, { pending: [], revoke: [primary] });
		else await vi.advanceTimersByTimeAsync(15 * 60_000 + 1);
		picked.resolve("team");

		await expect(login).rejects.toThrow("Kilo sign-in expired before completion. Run /login kilo to sign in again.");
		expect(readStoredKiloCredentials()).toBeUndefined();
		expect(readState(directory).pending).toEqual([]);
		if (state === "revoking") {
			expect(readState(directory).revoke).toEqual([primary]);
			expect(fetchMock).toHaveBeenCalledTimes(3);
		} else {
			if (state === "expired") {
				await reconcileKiloGrants({ force: true });
				expect(formBody(fetchMock.mock.calls[3]?.[1]).get("token")).toBe(refresh);
			} else {
				expect(fetchMock).toHaveBeenCalledTimes(3);
			}
			expect(existsSync(file)).toBe(false);
		}
	});

	test("revokes when the picker returns a choice that was not offered", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile("{}");
		const fetchMock = fetchSequence([
			deviceResponse(),
			mintResponse(),
			Response.json({ organizations: [{ id: "team", name: "Team" }] }),
			new Response(null, { status: 200 }),
		]);
		const login = loginKilo(loginCallbacks({ onSelect: vi.fn().mockResolvedValue("not-offered") }));
		void login.catch(() => undefined);
		await vi.advanceTimersByTimeAsync(5000);

		await expect(login).rejects.toThrow("Pi selected an unknown Kilo account.");
		expect(fetchMock.mock.calls[3]?.[0]).toBe(`${UTS_ISSUER}/revoke`);
		expect(readState(directory).pending).toEqual([]);
	});

	test("journals the grant before preparation and restarts the pending grace at handoff", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile("{}");
		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		fetchSequence([deviceResponse(), mintResponse(), profileResponse()]);
		const login = loginKilo(loginCallbacks(), () => {
			preparing.resolve();
			return prepared.promise;
		});
		await vi.advanceTimersByTimeAsync(5000);
		await preparing.promise;

		try {
			expect(readState(directory).pending).toEqual([{ refresh, grantId: sid, since: Date.now() }]);
			await vi.advanceTimersByTimeAsync(30_000);
		} finally {
			prepared.resolve();
			await expect(login).resolves.toMatchObject({ refresh });
		}
		expect(readState(directory).pending).toEqual([{ refresh, grantId: sid, since: Date.now() }]);
	});

	test("revokes a grant that the organization picker abandoned", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile(JSON.stringify({}));
		const fetchMock = fetchSequence([
			deviceResponse(),
			mintResponse(),
			new Response(JSON.stringify({ organizations: [{ id: "org-1", name: "Org 1" }] }), { status: 200 }),
			new Response(null, { status: 200 }),
		]);
		const onSelect = vi.fn().mockRejectedValue(new Error("picker failed"));

		const promise = loginKilo(loginCallbacks({ onSelect }));
		const rejection = expect(promise).rejects.toThrow("picker failed");
		await vi.advanceTimersByTimeAsync(5000);
		await rejection;

		const revokeCall = fetchMock.mock.calls.find(([url]) => url === `${UTS_ISSUER}/revoke`);
		expect(revokeCall).toBeDefined();
		expect(formBody(revokeCall?.[1]).get("token")).toBe(refresh);
		await vi.waitFor(() => expect(readState(directory).revoke).toEqual([]));
	});

	test("arms a retry when an abandoned grant cannot be revoked", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile(JSON.stringify({}));
		const loginFetch = fetchSequence([
			deviceResponse(),
			mintResponse(),
			new Response(JSON.stringify({ organizations: [{ id: "org-1", name: "Org 1" }] }), { status: 200 }),
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
		]);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const onSelect = vi.fn().mockRejectedValue(new Error("picker failed"));

		const promise = loginKilo(loginCallbacks({ onSelect }));
		const rejection = expect(promise).rejects.toThrow("picker failed");
		await vi.advanceTimersByTimeAsync(5000);
		await vi.advanceTimersByTimeAsync(3000);
		await rejection;
		expect(readState(directory).revoke).toHaveLength(1);

		const recovered = fetchSequence([new Response(null, { status: 200 })]);
		vi.stubGlobal("fetch", recovered);
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.advanceTimersByTimeAsync(0);

		expect(readState(directory).revoke).toEqual([]);
		expect(recovered).toHaveBeenCalledOnce();
		expect(loginFetch).toHaveBeenCalledTimes(6);
	});

	test("fails the sign-in when the grant record cannot be written", async () => {
		const directory = withAuthFile(JSON.stringify({}));
		const fetchMock = fetchSequence([
			deviceResponse({ interval: 1 }),
			mintResponse(),
			new Response(null, { status: 200 }),
		]);
		chmodSync(directory, 0o500);

		await expect(loginKilo(loginCallbacks())).rejects.toThrow(
			"Kilo sign-in could not be recorded. Please try again.",
		);
		expect(fetchMock.mock.calls.some(([url]) => url === `${UTS_ISSUER}/revoke`)).toBe(true);
		chmodSync(directory, 0o700);
	});
});

describe("getKiloAccessState", () => {
	test("reports a transient outage when the refresh exhausts retries", async () => {
		vi.useFakeTimers();
		withStoredCredential({ expires: Date.now() - 1_000 });
		fetchSequence([
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
		]);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);

		const promise = getKiloAccessState();
		await vi.advanceTimersByTimeAsync(3000);
		await expect(promise).resolves.toEqual({ status: "unavailable" });
	});

	test("reports signed-out for a terminal refusal", async () => {
		withStoredCredential({ expires: Date.now() - 1_000 });
		fetchSequence([oauthError("invalid_grant")]);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);

		await expect(getKiloAccessState()).resolves.toEqual({ status: "signed-out" });
	});

	test("reports unavailable when auth.json cannot be parsed", async () => {
		vi.stubEnv("KILO_API_KEY", "");
		withAuthFile("{");

		await expect(getKiloAccessState()).resolves.toEqual({ status: "unavailable" });
	});

	test("does not serve fallback tokens after a concurrent logout", async () => {
		vi.useFakeTimers();
		const directory = withStoredCredential({ expires: Date.now() + 30_000 });
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>().mockImplementation(async () => {
				writeFileSync(join(directory, "auth.json"), "{}");
				return oauthError("temporarily_unavailable", 503);
			}),
		);

		const promise = getKiloAccessState();
		await vi.advanceTimersByTimeAsync(3000);
		await expect(promise).resolves.toEqual({ status: "signed-out" });
	});

	test("does not publish tokens when another Pi removed the credential during the refresh", async () => {
		const directory = withStoredCredential({ expires: Date.now() - 1_000 });
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>().mockImplementation(async (input) => {
				if (String(input).endsWith("/token")) {
					writeFileSync(join(directory, "auth.json"), "{}");
					return mintResponse();
				}
				return new Response(null, { status: 500 });
			}),
		);

		await expect(getKiloAccessState()).resolves.toEqual({ status: "signed-out" });
	});
});

describe("reconcileKiloGrants", () => {
	test("commits a pending grant once Pi stored it", async () => {
		const directory = withStoredCredential();
		writeState(directory, {
			version: 1,
			pending: [{ ...primary, since: Date.now() }],
			revoke: [],
		});
		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchMock);

		await reconcileKiloGrants({ force: true });

		const state = readState(directory);
		expect(state.pending).toEqual([]);
		expect(state.active).toEqual(primary);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test("keeps the old grant while a replacement is not committed", async () => {
		const directory = withStoredCredential();
		writeState(directory, {
			version: 1,
			pending: [{ ...replacement, since: Date.now() }],
			active: primary,
		});
		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchMock);

		await reconcileKiloGrants({ force: true });

		expect(fetchMock).not.toHaveBeenCalled();
		expect(readState(directory).active).toEqual(primary);
		expect(readState(directory).revoke).toEqual([]);
	});

	test("revokes the replaced grant after Pi commits the new one", async () => {
		const directory = withAuthFile(
			JSON.stringify({ kilo: { ...storedCredential({ refresh: replacement.refresh }) } }),
		);
		writeState(directory, {
			version: 1,
			pending: [{ ...replacement, since: Date.now() }],
			active: primary,
			revoke: [primary],
		});
		const fetchMock = fetchSequence([new Response(null, { status: 200 })]);

		await reconcileKiloGrants({ force: true });

		const revokeBody = formBody(fetchMock.mock.calls[0]?.[1]);
		expect(revokeBody.get("token")).toBe(primary.refresh);
		expect(revokeBody.get("client_id")).toBe(CLIENT_ID);
		const state = readState(directory);
		expect(state.active).toEqual(replacement);
		expect(state.revoke).toEqual([]);
	});

	test("revokes the active grant after Pi removed the credential", async () => {
		const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
		temporaryDirectories.push(directory);
		vi.stubEnv("PI_CODING_AGENT_DIR", directory);
		writeState(directory, { version: 1, pending: [], active: primary, revoke: [] });
		const fetchMock = fetchSequence([new Response(null, { status: 200 })]);

		await reconcileKiloGrants({ force: true });

		expect(fetchMock.mock.calls[0]?.[0]).toBe(`${UTS_ISSUER}/revoke`);
		const state = readState(directory);
		expect(state.active).toBeUndefined();
		expect(state.revoke).toEqual([]);
	});

	test("revokes the grant when an API key replaced the OAuth credential", async () => {
		const directory = withAuthFile(JSON.stringify({ kilo: { type: "api_key", key: "api-key" } }));
		writeState(directory, { version: 1, pending: [], active: primary, revoke: [] });
		const fetchMock = fetchSequence([new Response(null, { status: 200 })]);

		await reconcileKiloGrants({ force: true });

		expect(fetchMock).toHaveBeenCalledOnce();
		expect(readState(directory).active).toBeUndefined();
	});

	test("leaves a recent pending grant alone while another credential is stored", async () => {
		const directory = withStoredCredential();
		writeState(directory, {
			version: 1,
			pending: [{ ...replacement, since: Date.now() }],
			revoke: [],
		});
		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchMock);

		await reconcileKiloGrants({ force: true });

		expect(fetchMock).not.toHaveBeenCalled();
		const state = readState(directory);
		expect(state.pending).toEqual([expect.objectContaining({ grantId: replacement.grantId })]);
		expect(state.active).toEqual(primary);
	});

	test("revokes a pending grant abandoned past the grace period", async () => {
		const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
		temporaryDirectories.push(directory);
		vi.stubEnv("PI_CODING_AGENT_DIR", directory);
		writeState(directory, {
			version: 1,
			pending: [{ ...replacement, since: Date.now() - 16 * 60_000 }],
			revoke: [],
		});
		const fetchMock = fetchSequence([new Response(null, { status: 200 })]);

		await reconcileKiloGrants({ force: true });

		expect(fetchMock).toHaveBeenCalledOnce();
		expect(readState(directory).pending).toEqual([]);
	});

	test("keeps a failed revocation queued and retries it later", async () => {
		vi.useFakeTimers();
		const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
		temporaryDirectories.push(directory);
		vi.stubEnv("PI_CODING_AGENT_DIR", directory);
		writeState(directory, { version: 1, pending: [], revoke: [primary] });
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const fetchMock = fetchSequence([
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
		]);

		const failed = reconcileKiloGrants({ force: true });
		await vi.advanceTimersByTimeAsync(3000);
		await failed;
		expect(readState(directory).revoke).toEqual([primary]);

		const recovered = fetchSequence([new Response(null, { status: 200 })]);
		await reconcileKiloGrants({ force: true });
		expect(recovered).toHaveBeenCalledOnce();
		expect(readState(directory).revoke).toEqual([]);
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	test("a forced pass runs a fresh snapshot after an in-flight pass", async () => {
		const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
		temporaryDirectories.push(directory);
		vi.stubEnv("PI_CODING_AGENT_DIR", directory);
		writeState(directory, { version: 1, pending: [], revoke: [primary] });
		const pendingRevoke = Promise.withResolvers<Response>();
		const fetchMock = vi.fn<typeof fetch>().mockReturnValueOnce(pendingRevoke.promise);
		vi.stubGlobal("fetch", fetchMock);

		const first = reconcileKiloGrants({ force: true });
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
		writeFileSync(
			join(directory, "auth.json"),
			JSON.stringify({ kilo: storedCredential({ refresh: replacement.refresh }) }),
		);
		const second = reconcileKiloGrants({ force: true });
		pendingRevoke.resolve(new Response(null, { status: 200 }));
		await Promise.all([first, second]);

		expect(readState(directory).active).toEqual(replacement);
	});

	test("retries a queued revocation while idle with backoff", async () => {
		vi.useFakeTimers();
		const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
		temporaryDirectories.push(directory);
		vi.stubEnv("PI_CODING_AGENT_DIR", directory);
		writeState(directory, { version: 1, pending: [], revoke: [primary] });
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const fetchMock = fetchSequence([
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
			oauthError("temporarily_unavailable", 503),
			new Response(null, { status: 200 }),
		]);

		const first = reconcileKiloGrants({ force: true });
		await vi.advanceTimersByTimeAsync(3000);
		await first;
		expect(readState(directory).revoke).toEqual([primary]);
		expect(fetchMock).toHaveBeenCalledTimes(3);

		// The retry is armed 30 seconds after the failed pass.
		await vi.advanceTimersByTimeAsync(29_999);
		expect(fetchMock).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1);
		await vi.advanceTimersByTimeAsync(0);

		expect(readState(directory).revoke).toEqual([]);
		expect(fetchMock).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(16 * 60_000);
		expect(fetchMock).toHaveBeenCalledTimes(4);
	});

	test("retries a failed reconciliation even without a queued revocation", async () => {
		vi.useFakeTimers();
		const directory = withStoredCredential();
		writeState(directory, { version: 1, pending: [{ ...primary, since: Date.now() }] });
		const grants = join(directory, GRANT_DIRECTORY);
		chmodSync(grants, 0o500);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const quiet = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", quiet);
		try {
			const failed = reconcileKiloGrants({ force: true });
			await vi.advanceTimersByTimeAsync(0);
			await failed;
			expect(readState(directory).pending).toHaveLength(1);

			chmodSync(grants, 0o700);
			await vi.advanceTimersByTimeAsync(30_000);
			await vi.advanceTimersByTimeAsync(0);

			expect(readState(directory).pending).toEqual([]);
			expect(readState(directory).active).toEqual(primary);
			expect(quiet).not.toHaveBeenCalled();
		} finally {
			chmodSync(grants, 0o700);
		}
	});

	test("retries when the grant directory cannot be read", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile(JSON.stringify({}));
		const grants = join(directory, GRANT_DIRECTORY);
		mkdirSync(grants, { recursive: true });
		chmodSync(grants, 0o000);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const quiet = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", quiet);
		try {
			const failed = reconcileKiloGrants({ force: true });
			await vi.advanceTimersByTimeAsync(0);
			await failed;

			expect(quiet).not.toHaveBeenCalled();
			// An unreadable directory is not an empty one: the pass must schedule a retry.
			expect(vi.getTimerCount()).toBeGreaterThan(0);

			chmodSync(grants, 0o700);
			await vi.advanceTimersByTimeAsync(30_000);
			await vi.advanceTimersByTimeAsync(0);
		} finally {
			chmodSync(grants, 0o700);
		}
	});

	test("backs off when auth.json is unreadable", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile("{");
		writeState(directory, {
			version: 1,
			pending: [{ ...replacement, since: Date.now() - 16 * 60_000 }],
		});
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const fetchMock = fetchSequence([new Response(null, { status: 200 })]);
		await reconcileKiloGrants({ force: true });

		// The pass proves nothing while auth.json is unreadable; it must not re-run at 0 ms.
		writeFileSync(join(directory, "auth.json"), "{}");
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchMock).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(30_000);
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(readState(directory).pending).toEqual([]);
	});

	test("retries when a grant file cannot be read", async () => {
		vi.useFakeTimers();
		const directory = withAuthFile(JSON.stringify({}));
		writeState(directory, { version: 1, pending: [], revoke: [primary] });
		const blocked = join(directory, GRANT_DIRECTORY, "blocked.json");
		writeFileSync(blocked, "{}");
		chmodSync(blocked, 0o000);
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const fetchMock = fetchSequence([new Response(null, { status: 200 })]);
		try {
			const failed = reconcileKiloGrants({ force: true });
			await vi.advanceTimersByTimeAsync(0);
			await failed;

			expect(fetchMock).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBeGreaterThan(0);

			chmodSync(blocked, 0o600);
			await vi.advanceTimersByTimeAsync(30_000);
			await vi.advanceTimersByTimeAsync(0);
			expect(fetchMock).toHaveBeenCalledOnce();
			expect(readState(directory).revoke).toEqual([]);
		} finally {
			chmodSync(blocked, 0o600);
		}
	});

	test("re-reads auth.json before revoking each queued grant", async () => {
		const directory = withAuthFile(JSON.stringify({}));
		writeState(directory, { version: 1, pending: [], revoke: [primary, replacement] });
		const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
			const token = formBody(init).get("token");
			const stored = token === primary.refresh ? replacement : primary;
			writeFileSync(
				join(directory, "auth.json"),
				JSON.stringify({ kilo: storedCredential({ refresh: stored.refresh }) }),
			);
			return new Response(null, { status: 200 });
		});
		vi.stubGlobal("fetch", fetchMock);

		await reconcileKiloGrants({ force: true });

		expect(fetchMock).toHaveBeenCalledOnce();
		expect(readState(directory).revoke).toHaveLength(1);
	});

	test("wakes when a locally issued pending grant outlives its grace", async () => {
		localDesktop();
		vi.stubEnv("KILO_DEVICE_AUTH", "1");
		vi.useFakeTimers();
		const directory = withAuthFile(JSON.stringify({}));
		fetchSequence([deviceResponse(), mintResponse(), profileResponse()]);
		const promise = loginKilo(
			loginCallbacks({
				onAuth: () => {
					throw new Error("Expected device sign-in");
				},
			}),
		);
		void promise.catch(() => undefined);
		await vi.advanceTimersByTimeAsync(5000);
		await promise;
		expect(readState(directory).pending).toHaveLength(1);

		const quiet = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", quiet);
		await reconcileKiloGrants({ force: true });
		expect(quiet).not.toHaveBeenCalled();
		expect(readState(directory).pending).toHaveLength(1);
		expect(vi.getTimerCount()).toBeGreaterThan(0);

		const revokeFetch = fetchSequence([new Response(null, { status: 200 })]);
		await vi.advanceTimersByTimeAsync(60_001);
		await vi.advanceTimersByTimeAsync(0);

		expect(revokeFetch).toHaveBeenCalledOnce();
		expect(readState(directory).pending).toEqual([]);
		expect(readState(directory).revoke).toEqual([]);
	});

	test("never revokes when auth.json is truncated", async () => {
		const directory = withAuthFile("{");
		writeState(directory, { version: 1, pending: [], active: primary, revoke: [] });
		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchMock);

		await reconcileKiloGrants({ force: true });

		expect(fetchMock).not.toHaveBeenCalled();
		expect(readState(directory).active).toEqual(primary);
	});

	test("ignores a crash leftover and an unreadable grant file", async () => {
		const directory = withStoredCredential();
		const grants = join(directory, GRANT_DIRECTORY);
		mkdirSync(grants, { recursive: true });
		const temporary = join(grants, `${primary.grantId}.json.999.dead.tmp`);
		writeFileSync(temporary, '{"version":1,"grantId":"broken"');
		const broken = join(grants, "broken.json");
		writeFileSync(broken, "{");
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchMock);

		await expect(reconcileKiloGrants({ force: true })).resolves.toBeUndefined();

		expect(fetchMock).not.toHaveBeenCalled();
		expect(readState(directory).active).toEqual(primary);
		expect(readFileSync(temporary, "utf8")).toBe('{"version":1,"grantId":"broken"');
		expect(readFileSync(broken, "utf8")).toBe("{");
	});

	test("revokes a locally issued pending grant only on a forced local pass", async () => {
		localDesktop();
		vi.stubEnv("KILO_DEVICE_AUTH", "1");
		vi.useFakeTimers();
		const directory = withAuthFile(JSON.stringify({}));
		const loginFetch = fetchSequence([deviceResponse(), mintResponse(), profileResponse()]);
		const promise = loginKilo(
			loginCallbacks({
				onAuth: () => {
					throw new Error("Expected device sign-in");
				},
			}),
		);
		void promise.catch(() => undefined);
		await vi.advanceTimersByTimeAsync(5000);
		await promise;
		expect(readState(directory).pending).toHaveLength(1);

		const quiet = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", quiet);
		await reconcileKiloGrants({ force: true });
		expect(quiet).not.toHaveBeenCalled();
		expect(readState(directory).pending).toHaveLength(1);

		const revokeFetch = fetchSequence([new Response(null, { status: 200 })]);
		await reconcileKiloGrants({ force: true, local: true });
		expect(revokeFetch.mock.calls[0]?.[0]).toBe(`${UTS_ISSUER}/revoke`);
		expect(readState(directory).pending).toEqual([]);
		expect(readState(directory).revoke).toEqual([]);
		expect(loginFetch).toHaveBeenCalledTimes(3);
	});
});

describe("per-grant files", () => {
	test("ignores a grant file whose name and token disagree", async () => {
		const directory = withStoredCredential();
		const grants = join(directory, GRANT_DIRECTORY);
		mkdirSync(grants, { recursive: true });
		writeFileSync(join(grants, "copied.json"), JSON.stringify({ version: 1, ...replacement, state: "revoke" }));
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchMock);

		await reconcileKiloGrants({ force: true });

		expect(fetchMock).not.toHaveBeenCalled();
		expect(existsSync(join(grants, "copied.json"))).toBe(true);
	});

	test("queues the displaced active grant when a pending grant commits", async () => {
		const directory = withAuthFile(JSON.stringify({ kilo: storedCredential({ refresh: replacement.refresh }) }));
		writeState(directory, {
			version: 1,
			pending: [{ ...replacement, since: Date.now() }],
			active: primary,
			revoke: [],
		});
		const fetchMock = fetchSequence([new Response(null, { status: 200 })]);

		await reconcileKiloGrants({ force: true });

		expect(formBody(fetchMock.mock.calls[0]?.[1]).get("token")).toBe(primary.refresh);
		const state = readState(directory);
		expect(state.active).toEqual(replacement);
		expect(state.revoke).toEqual([]);
	});
});

describe("watchKiloCredentials", () => {
	test("reports an auth.json change and stops on dispose", async () => {
		const directory = mkdtempSync(join(tmpdir(), "kilo-auth-test-"));
		temporaryDirectories.push(directory);
		vi.stubEnv("PI_CODING_AGENT_DIR", directory);
		const onChange = vi.fn();
		const stop = watchKiloCredentials(onChange);
		try {
			writeFileSync(join(directory, "auth.json"), "{}");
			await vi.waitFor(() => expect(onChange).toHaveBeenCalled(), { timeout: 3000, interval: 50 });
			stop();
			const calls = onChange.mock.calls.length;
			writeFileSync(join(directory, "auth.json"), JSON.stringify({ kilo: { type: "api_key" } }));
			await new Promise((resolve) => setTimeout(resolve, 400));
			expect(onChange.mock.calls.length).toBe(calls);
		} finally {
			stop();
		}
	});
});

describe("api routes", () => {
	test("reads the personal catalog from the AI gateway", async () => {
		const fetchMock = fetchSequence([new Response(JSON.stringify({ data: [] }), { status: 200 })]);

		await fetchKiloModelCatalog({ token: "gateway-token" });

		expect(fetchMock.mock.calls[0]?.[0]).toBe(`${KILO_GATEWAY_BASE}/models`);
	});

	test("reads an organization catalog from the AI gateway with the organization header", async () => {
		const fetchMock = fetchSequence([new Response(JSON.stringify({ data: [] }), { status: 200 })]);

		await fetchKiloModelCatalog({ token: "gateway-token", organizationId: "organization-id" });

		expect(fetchMock.mock.calls[0]?.[0]).toBe(`${KILO_GATEWAY_BASE}/models`);
		expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
			Authorization: "Bearer gateway-token",
			"X-KiloCode-OrganizationId": "organization-id",
		});
	});

	test("reads personal usage without an organization header", async () => {
		const fetchMock = fetchSequence([new Response(JSON.stringify({ usage: [] }), { status: 200 })]);

		await fetchKiloUsageEntries(
			{
				apiToken: "profile-token",
				gatewayToken: "gateway-token",
				organizationId: "organization-id",
				kind: "uts",
			},
			"week",
		);

		expect(fetchMock.mock.calls[0]?.[0]).toBe(`${KILO_API_BASE}/api/profile/usage?period=week&viewType=personal`);
		expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({ Authorization: "Bearer profile-token" });
	});

	test("reads the personal balance without an organization header", async () => {
		const fetchMock = fetchSequence([new Response(JSON.stringify({ balance: 12.34 }), { status: 200 })]);

		await expect(fetchKiloBalance({ apiToken: "profile-token", kind: "uts" })).resolves.toBe(12.34);
		expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
			Authorization: "Bearer profile-token",
			"Content-Type": "application/json",
		});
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
			signal: expect.any(AbortSignal),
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

	test("returns undefined for the personal account", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn<typeof fetch>()
				.mockResolvedValue(new Response(JSON.stringify({ organizations: [{ id: "org-1", name: "Org 1" }] }))),
		);
		const onSelect = vi.fn().mockResolvedValue("personal");

		await expect(selectKiloOrganization("token", { onSelect })).resolves.toBeUndefined();
	});

	test("treats a dismissed account picker as cancellation, not personal selection", async () => {
		fetchSequence([Response.json({ organizations: [{ id: "org-1", name: "Org 1" }] })]);

		await expect(selectKiloOrganization("token", { onSelect: vi.fn().mockResolvedValue(undefined) })).rejects.toThrow(
			"Login cancelled",
		);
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
