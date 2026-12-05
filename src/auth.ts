import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import Type from "typebox";
import Value from "typebox/value";
import { fetchKiloProfile, type KiloAccess, type KiloProfile } from "./api.ts";

export type { KiloAccess } from "./api.ts";

/** The UTS issuer that signs in every Kilo client. */
const UTS_ISSUER = "https://uts.kiloapps.io";
/** UTS registers Pi under the CLI's first-party public client: device grant and DPoP, no secret. */
const UTS_CLIENT_ID = "kilo-cli";
const PROFILE_SCOPE = "kilo-api:profile.read";
const GATEWAY_SCOPE = "kilo-gateway:inference";
const PROFILE_AUDIENCE = "kilo-api";
const GATEWAY_AUDIENCE = "kilo-gateway";
const GRANT_SCOPES = `${PROFILE_SCOPE} ${GATEWAY_SCOPE}`;
const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const DEFAULT_POLL_INTERVAL_MS = 5000;
const SLOW_DOWN_MS = 5000;
const HTTP_TIMEOUT_MS = 10_000;
const ACCESS_VALIDITY_MARGIN_MS = 60_000;
const MAX_TRANSIENT_RETRIES = 2;
const REFRESH_TOKEN_PATTERN = "^kilo_rt_[A-Za-z0-9_-]{65}$";
const DEVICE_KEY_PATTERN = "^[A-Za-z0-9_-]+$";
/** Remembers the live refresh grant so a sign-out can revoke it (Pi owns and deletes auth.json). */
const GRANT_MARKER_FILE = "kilo-uts-grant.json";

/** A UTS device key is a P-256 private key in PKCS#8 DER, base64url-encoded. */
const DeviceKey = Type.String({ pattern: DEVICE_KEY_PATTERN });

const KiloCredentialFields = Type.Object(
	{
		refresh: Type.String({ pattern: REFRESH_TOKEN_PATTERN }),
		access: Type.String({ minLength: 1 }),
		apiAccess: Type.String({ minLength: 1 }),
		dpopKey: DeviceKey,
		expires: Type.Number(),
		accountId: Type.Optional(Type.String()),
	},
	{ additionalProperties: true },
);
type KiloCredentialFields = Type.Static<typeof KiloCredentialFields>;
export type KiloCredentials = KiloCredentialFields;

const AuthFile = Type.Object(
	{
		kilo: Type.Optional(Type.Object({ type: Type.Optional(Type.String()) }, { additionalProperties: true })),
	},
	{ additionalProperties: true },
);

const GrantMarker = Type.Object(
	{ refresh: Type.String({ pattern: REFRESH_TOKEN_PATTERN }) },
	{ additionalProperties: true },
);

const DeviceAuthorization = Type.Object(
	{
		device_code: Type.String({ minLength: 1 }),
		user_code: Type.String({ minLength: 1 }),
		verification_uri: Type.String({ minLength: 1 }),
		expires_in: Type.Integer({ minimum: 1 }),
		interval: Type.Optional(Type.Integer({ minimum: 1 })),
	},
	{ additionalProperties: true },
);
type DeviceAuthorization = Type.Static<typeof DeviceAuthorization>;

const IssuedToken = Type.Object(
	{
		access_token: Type.String({ minLength: 1 }),
		token_type: Type.Literal("Bearer"),
		expires_in: Type.Integer({ minimum: 1 }),
		audience: Type.String({ minLength: 1 }),
		scope: Type.String({ minLength: 1 }),
	},
	{ additionalProperties: true },
);

const TokenResponse = Type.Object(
	{
		access_token: Type.String({ minLength: 1 }),
		token_type: Type.Literal("Bearer"),
		expires_in: Type.Integer({ minimum: 1 }),
		scope: Type.String({ minLength: 1 }),
		issued_tokens: Type.Array(IssuedToken, { minItems: 1 }),
		refresh_token: Type.Optional(Type.String({ minLength: 1 })),
		refresh_token_expires_in: Type.Optional(Type.Integer({ minimum: 1 })),
	},
	{ additionalProperties: true },
);
type TokenResponse = Type.Static<typeof TokenResponse>;

const AccessTokenClaims = Type.Object(
	{
		iss: Type.String(),
		sub: Type.String({ minLength: 1 }),
		sid: Type.String({ minLength: 1 }),
		aud: Type.String({ minLength: 1 }),
		scope: Type.String({ minLength: 1 }),
		client_id: Type.String({ minLength: 1 }),
		exp: Type.Integer({ minimum: 1 }),
	},
	{ additionalProperties: true },
);
type AccessTokenClaims = Type.Static<typeof AccessTokenClaims>;

const PublicJwk = Type.Object(
	{ crv: Type.Literal("P-256"), kty: Type.Literal("EC"), x: Type.String(), y: Type.String() },
	{ additionalProperties: true },
);

const OAuthFailure = Type.Object({ error: Type.String({ minLength: 1 }) }, { additionalProperties: true });

/** A sign-in failure with the OAuth error that caused it, when the issuer answered one. */
class KiloAuthError extends Error {
	readonly status: number;
	readonly code: string | undefined;
	readonly retryAfterMs: number;
	readonly retryable: boolean;

	constructor(
		message: string,
		details: { status?: number; code?: string; retryAfterMs?: number; retryable?: boolean } = {},
	) {
		super(message);
		this.name = "KiloAuthError";
		this.status = details.status ?? 0;
		this.code = details.code;
		this.retryAfterMs = details.retryAfterMs ?? 0;
		this.retryable = details.retryable === true;
	}
}

function invalidResponse(): KiloAuthError {
	return new KiloAuthError("Kilo returned an invalid sign-in response. Please try again.");
}

const INVALID_CREDENTIAL_MESSAGE = "Kilo sign-in uses an outdated credential. Run /login kilo to sign in again.";

function invalidCredential(): KiloAuthError {
	return new KiloAuthError(INVALID_CREDENTIAL_MESSAGE);
}

function temporarilyUnavailable(): KiloAuthError {
	return new KiloAuthError("Kilo sign-in is temporarily unavailable. Please try again.", { retryable: true });
}

export function getEnvOrganizationId(): string | undefined {
	return process.env.KILO_ORG_ID || process.env.KILOCODE_ORGANIZATION_ID;
}

export function getAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function parseCredential(value: unknown): KiloCredentialFields | undefined {
	try {
		return Value.Decode(KiloCredentialFields, value);
	} catch {
		return undefined;
	}
}

export function readStoredKiloCredentials(): KiloCredentials | undefined {
	try {
		const authPath = join(getAgentDir(), "auth.json");
		if (!existsSync(authPath)) return undefined;
		const auth = Value.Decode(AuthFile, JSON.parse(readFileSync(authPath, "utf8")));
		if (auth.kilo?.type !== "oauth") return undefined;
		return parseCredential(auth.kilo);
	} catch {
		return undefined;
	}
}

/** A stored credential or any object claiming an account id, as tests and callers pass it. */
type OrganizationCredential = OAuthCredentials | { accountId?: unknown };

export function getCredentialOrganizationId(credentials?: OrganizationCredential): string | undefined {
	if (credentials === undefined || !("accountId" in credentials)) return undefined;
	const { accountId } = credentials;
	return typeof accountId === "string" && accountId.trim() ? accountId : undefined;
}

export function getEffectiveOrganizationId(credentials?: OrganizationCredential): string | undefined {
	return getCredentialOrganizationId(credentials) ?? getEnvOrganizationId();
}

function grantMarkerPath(): string {
	return join(getAgentDir(), GRANT_MARKER_FILE);
}

function readGrantMarker(): string | undefined {
	try {
		const path = grantMarkerPath();
		if (!existsSync(path)) return undefined;
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return Value.Decode(GrantMarker, parsed).refresh;
	} catch {
		return undefined;
	}
}

function writeGrantMarker(refresh: string): void {
	try {
		mkdirSync(getAgentDir(), { recursive: true, mode: 0o700 });
		writeFileSync(grantMarkerPath(), JSON.stringify({ refresh }), { mode: 0o600 });
	} catch (error) {
		console.warn("[kilo] Failed to record the Kilo sign-in grant:", error instanceof Error ? error.message : error);
	}
}

function removeGrantMarker(): void {
	try {
		rmSync(grantMarkerPath(), { force: true });
	} catch {
		// The next sign-in revokes the recorded grant anyway.
	}
}

/** True when Pi still holds any Kilo OAuth credential, UTS-shaped or not. */
function hasStoredKiloEntry(): boolean {
	const authPath = join(getAgentDir(), "auth.json");
	if (!existsSync(authPath)) return false;
	try {
		const parsed: unknown = JSON.parse(readFileSync(authPath, "utf8"));
		if (typeof parsed !== "object" || parsed === null) return true;
		return "kilo" in parsed;
	} catch {
		return true;
	}
}

function base64urlJson(value: unknown): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function devicePrivateKey(key: string) {
	try {
		return createPrivateKey({ key: Buffer.from(key, "base64url"), type: "pkcs8", format: "der" });
	} catch {
		throw invalidCredential();
	}
}

/** Creates the P-256 key every token request proves possession of (RFC 9449). */
export function createDeviceKey(): string {
	const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	return privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url");
}

/** A DPoP proof for one POST to `url`, signed with the device key. */
export function dpopProof(key: string, url: string): string {
	const privateKey = devicePrivateKey(key);
	let jwk: Type.Static<typeof PublicJwk>;
	try {
		jwk = Value.Decode(PublicJwk, createPublicKey(privateKey).export({ format: "jwk" }));
	} catch {
		throw invalidCredential();
	}
	const input = `${base64urlJson({ typ: "dpop+jwt", alg: "ES256", jwk })}.${base64urlJson({
		htu: url,
		htm: "POST",
		iat: Math.floor(Date.now() / 1000),
		jti: randomUUID(),
	})}`;
	const signature = sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" });
	return `${input}.${signature.toString("base64url")}`;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	if (signal?.aborted) {
		reject(new Error("Login cancelled"));
		return promise;
	}
	const timeout = setTimeout(resolve, ms);
	signal?.addEventListener(
		"abort",
		() => {
			clearTimeout(timeout);
			reject(new Error("Login cancelled"));
		},
		{ once: true },
	);
	return promise;
}

function retryAfterMs(value: string | null): number {
	if (!value) return 0;
	const seconds = Number(value);
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

async function readErrorCode(response: Response): Promise<string | undefined> {
	try {
		return Value.Decode(OAuthFailure, await response.json()).error;
	} catch {
		return undefined;
	}
}

/** The user-facing message of an issuer refusal, before the caller classifies it. */
function failureMessage(status: number, code: string | undefined): string {
	return `Failed to sign in to Kilo (HTTP ${status}${code ? `, ${code}` : ""}).`;
}

async function postForm(path: string, body: URLSearchParams, key?: string, signal?: AbortSignal): Promise<Response> {
	const url = `${UTS_ISSUER}${path}`;
	const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
	if (key) headers.DPoP = dpopProof(key, url);
	const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
	const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	try {
		return await fetch(url, { method: "POST", headers, body, signal: requestSignal });
	} catch (error) {
		if (signal?.aborted) throw new Error("Login cancelled");
		if (error instanceof Error && error.name === "TimeoutError") throw temporarilyUnavailable();
		throw temporarilyUnavailable();
	}
}

/** Replays a request the issuer marked transient, at most `MAX_TRANSIENT_RETRIES` times. */
async function withTransientRetry<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	for (let attempt = 0; ; attempt += 1) {
		try {
			return await run();
		} catch (error) {
			if (!(error instanceof KiloAuthError) || !error.retryable) throw error;
			if (attempt >= MAX_TRANSIENT_RETRIES) throw temporarilyUnavailable();
			await abortableSleep(1000 * 2 ** attempt, signal);
		}
	}
}

async function requestTokens(body: URLSearchParams, key: string, signal?: AbortSignal): Promise<TokenResponse> {
	const response = await postForm("/token", body, key, signal);
	if (!response.ok) {
		const code = await readErrorCode(response);
		throw new KiloAuthError(failureMessage(response.status, code), {
			status: response.status,
			code,
			retryAfterMs: retryAfterMs(response.headers.get("Retry-After")),
			retryable: code === "temporarily_unavailable" || response.status >= 500,
		});
	}
	try {
		return Value.Decode(TokenResponse, await response.json());
	} catch {
		throw invalidResponse();
	}
}

function decodeClaims(token: string): AccessTokenClaims {
	const payload = token.split(".")[1];
	if (payload === undefined) throw invalidResponse();
	try {
		const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		return Value.Decode(AccessTokenClaims, claims);
	} catch {
		throw invalidResponse();
	}
}

/** The grant id a first-party refresh token names, which every access token repeats as `sid`. */
function refreshGrantId(refresh: string): string | undefined {
	const bytes = Buffer.from(refresh.slice("kilo_rt_".length, "kilo_rt_".length + 22), "base64url");
	if (bytes.length !== 16) return undefined;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface MintedAccess {
	/** The Kilo API token: profile, usage and balance. */
	profileToken: string;
	/** The AI gateway token: inference and the model catalog. */
	gatewayToken: string;
	expires: number;
}

/** Selects the two audience tokens and checks they belong to one live UTS grant. */
function selectTokens(response: TokenResponse, refresh: string): MintedAccess {
	const profile = response.issued_tokens.find((token) => token.scope === PROFILE_SCOPE);
	const gateway = response.issued_tokens.find((token) => token.scope === GATEWAY_SCOPE);
	if (
		profile === undefined ||
		gateway === undefined ||
		profile.audience !== PROFILE_AUDIENCE ||
		gateway.audience !== GATEWAY_AUDIENCE
	) {
		throw invalidResponse();
	}
	const profileClaims = decodeClaims(profile.access_token);
	const gatewayClaims = decodeClaims(gateway.access_token);
	const bound =
		profileClaims.iss === UTS_ISSUER &&
		gatewayClaims.iss === UTS_ISSUER &&
		profileClaims.client_id === UTS_CLIENT_ID &&
		gatewayClaims.client_id === UTS_CLIENT_ID &&
		profileClaims.scope === PROFILE_SCOPE &&
		gatewayClaims.scope === GATEWAY_SCOPE &&
		profileClaims.sub === gatewayClaims.sub &&
		profileClaims.sid === gatewayClaims.sid &&
		refreshGrantId(refresh) === profileClaims.sid;
	if (!bound) throw invalidResponse();
	const expires = Math.min(profileClaims.exp, gatewayClaims.exp) * 1000;
	if (expires <= Date.now()) throw invalidResponse();
	return { profileToken: profile.access_token, gatewayToken: gateway.access_token, expires };
}

async function refreshAccess(refresh: string, key: string, signal?: AbortSignal): Promise<MintedAccess> {
	return withTransientRetry(async () => {
		const response = await requestTokens(
			new URLSearchParams({ client_id: UTS_CLIENT_ID, grant_type: "refresh_token", refresh_token: refresh }),
			key,
			signal,
		);
		return selectTokens(response, refresh);
	}, signal);
}

async function revokeGrant(refresh: string, signal?: AbortSignal): Promise<void> {
	await withTransientRetry(async () => {
		const response = await postForm(
			"/revoke",
			new URLSearchParams({ token: refresh, token_type_hint: "refresh_token", client_id: UTS_CLIENT_ID }),
			undefined,
			signal,
		);
		if (!response.ok) {
			throw new KiloAuthError(`Failed to sign out of Kilo (HTTP ${response.status}).`, {
				status: response.status,
				retryable: response.status >= 500,
			});
		}
	}, signal);
}

/** Revokes the grant a stored credential names before a new sign-in replaces it. */
async function revokeStoredKiloGrant(): Promise<void> {
	const refresh = readStoredKiloCredentials()?.refresh ?? readGrantMarker();
	if (refresh === undefined) return;
	try {
		await revokeGrant(refresh);
	} catch (error) {
		console.warn(
			"[kilo] Failed to revoke the previous Kilo sign-in:",
			error instanceof Error ? error.message : error,
		);
	}
	removeGrantMarker();
}

/**
 * Revokes the grant a completed sign-out left behind. Pi deletes the credential from auth.json
 * without telling extensions, so the marker written at sign-in is the only record of the grant.
 */
export async function revokeAbandonedKiloGrant(): Promise<void> {
	const refresh = readGrantMarker();
	if (refresh === undefined || hasStoredKiloEntry()) return;
	try {
		await revokeGrant(refresh);
	} catch (error) {
		console.warn("[kilo] Failed to revoke the Kilo sign-in:", error instanceof Error ? error.message : error);
		return;
	}
	removeGrantMarker();
}

async function startDeviceAuthorization(signal?: AbortSignal): Promise<DeviceAuthorization> {
	return withTransientRetry(async () => {
		const response = await postForm(
			"/device_authorization",
			new URLSearchParams({ client_id: UTS_CLIENT_ID, scope: GRANT_SCOPES }),
			undefined,
			signal,
		);
		if (!response.ok) {
			const code = await readErrorCode(response);
			if (response.status === 429 || code === "slow_down") {
				throw new KiloAuthError("Too many pending Kilo sign-in requests. Please try again later.", {
					status: response.status,
					code,
				});
			}
			throw new KiloAuthError(failureMessage(response.status, code), {
				status: response.status,
				code,
				retryAfterMs: retryAfterMs(response.headers.get("Retry-After")),
				retryable: code === "temporarily_unavailable" || response.status >= 500,
			});
		}
		try {
			const device = Value.Decode(DeviceAuthorization, await response.json());
			if (device.verification_uri !== `${UTS_ISSUER}/device`) throw invalidResponse();
			return device;
		} catch (error) {
			throw error instanceof KiloAuthError ? error : invalidResponse();
		}
	}, signal);
}

interface CompletedLogin extends MintedAccess {
	refresh: string;
}

async function pollDeviceAuthorization(
	device: DeviceAuthorization,
	key: string,
	callbacks: OAuthLoginCallbacks,
): Promise<CompletedLogin> {
	const deadline = Date.now() + device.expires_in * 1000;
	let interval = (device.interval ?? DEFAULT_POLL_INTERVAL_MS / 1000) * 1000;
	let delay = interval;
	const body = new URLSearchParams({
		client_id: UTS_CLIENT_ID,
		grant_type: DEVICE_CODE_GRANT,
		device_code: device.device_code,
	});

	for (;;) {
		if (callbacks.signal?.aborted) throw new Error("Login cancelled");
		if (Date.now() + delay >= deadline) {
			throw new KiloAuthError("Authentication timed out. Please try again.", { retryable: true });
		}
		await abortableSleep(delay, callbacks.signal);

		let response: TokenResponse;
		try {
			response = await requestTokens(body, key, callbacks.signal);
		} catch (error) {
			if (!(error instanceof KiloAuthError)) throw error;
			if (callbacks.signal?.aborted) throw new Error("Login cancelled");
			if (error.code === "authorization_pending") {
				delay = interval;
				continue;
			}
			if (error.code === "slow_down") {
				interval += SLOW_DOWN_MS;
				delay = Math.max(interval, error.retryAfterMs);
				continue;
			}
			if (error.code === "access_denied") {
				throw new KiloAuthError("Authorization denied by user.");
			}
			if (error.code === "expired_token") {
				throw new KiloAuthError("Authorization code expired. Please try again.");
			}
			if (error.retryable) {
				delay = Math.max(interval, error.retryAfterMs) * 2;
				continue;
			}
			throw error;
		}

		const refresh = response.refresh_token;
		if (refresh === undefined || response.refresh_token_expires_in === undefined) {
			throw new KiloAuthError("Kilo did not issue a refresh grant. Please try again.");
		}
		return { refresh, ...selectTokens(response, refresh) };
	}
}

export async function loginKilo(callbacks: OAuthLoginCallbacks): Promise<KiloCredentials> {
	await revokeStoredKiloGrant();
	callbacks.onProgress?.("Starting Kilo sign-in...");
	const device = await startDeviceAuthorization(callbacks.signal);
	callbacks.onDeviceCode({
		userCode: device.user_code,
		verificationUri: device.verification_uri,
		intervalSeconds: device.interval ?? DEFAULT_POLL_INTERVAL_MS / 1000,
		expiresInSeconds: device.expires_in,
	});
	callbacks.onProgress?.("Waiting for browser authorization...");
	const key = createDeviceKey();
	const minted = await pollDeviceAuthorization(device, key, callbacks);
	callbacks.onProgress?.("Login successful!");
	const organizationId = await selectKiloOrganization(minted.profileToken, callbacks);
	const credentials: KiloCredentials = {
		refresh: minted.refresh,
		access: minted.gatewayToken,
		apiAccess: minted.profileToken,
		dpopKey: key,
		expires: minted.expires,
		...(organizationId ? { accountId: organizationId } : {}),
	};
	writeGrantMarker(credentials.refresh);
	return credentials;
}

function refreshFailureMessage(error: unknown): string {
	if (error instanceof KiloAuthError) {
		if (error.code === "invalid_grant") {
			return "Kilo sign-in is no longer active. Run /login kilo to sign in again.";
		}
		if (error.code === "invalid_dpop_proof") {
			return "Kilo sign-in could not be verified. Run /login kilo to sign in again.";
		}
		return error.message;
	}
	return error instanceof Error ? error.message : "Failed to refresh Kilo sign-in.";
}

export async function refreshKiloToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
	const stored = parseCredential(credentials);
	if (stored === undefined) throw new Error(INVALID_CREDENTIAL_MESSAGE);
	if (credentials.expires - Date.now() > ACCESS_VALIDITY_MARGIN_MS) return credentials;
	const minted = await refreshAccess(stored.refresh, stored.dpopKey).catch((error: unknown) => {
		throw new Error(refreshFailureMessage(error));
	});
	return { ...credentials, access: minted.gatewayToken, apiAccess: minted.profileToken, expires: minted.expires };
}

interface CachedAccess extends MintedAccess {
	refresh: string;
	/** The stored gateway token this mint answers for; a newer stored mint replaces it. */
	sourceAccess: string;
}

let cachedAccess: CachedAccess | undefined;

/**
 * The credentials for Kilo API reads and gateway inference. Minted access tokens live ten minutes,
 * so a stored pair close to expiry is refreshed here: Pi refreshes too, but only when a model
 * request needs a key, and the catalog and usage calls happen outside that path.
 */
export async function getKiloAccess(): Promise<KiloAccess | undefined> {
	const credentials = readStoredKiloCredentials();
	const organizationId = getEffectiveOrganizationId(credentials);
	if (credentials === undefined) {
		const token = process.env.KILO_API_KEY;
		return token ? { apiToken: token, gatewayToken: token, organizationId } : undefined;
	}
	if (
		cachedAccess?.refresh === credentials.refresh &&
		cachedAccess.sourceAccess === credentials.access &&
		cachedAccess.expires - Date.now() > ACCESS_VALIDITY_MARGIN_MS
	) {
		return { apiToken: cachedAccess.profileToken, gatewayToken: cachedAccess.gatewayToken, organizationId };
	}
	if (credentials.expires - Date.now() > ACCESS_VALIDITY_MARGIN_MS) {
		cachedAccess = {
			refresh: credentials.refresh,
			sourceAccess: credentials.access,
			profileToken: credentials.apiAccess,
			gatewayToken: credentials.access,
			expires: credentials.expires,
		};
		return { apiToken: credentials.apiAccess, gatewayToken: credentials.access, organizationId };
	}
	try {
		const minted = await refreshAccess(credentials.refresh, credentials.dpopKey);
		cachedAccess = { refresh: credentials.refresh, sourceAccess: credentials.access, ...minted };
		return { apiToken: minted.profileToken, gatewayToken: minted.gatewayToken, organizationId };
	} catch (error) {
		// Keep the stored tokens so the caller sees the API's 401 rather than a false sign-out.
		console.warn("[kilo] Failed to refresh Kilo sign-in:", refreshFailureMessage(error));
		return { apiToken: credentials.apiAccess, gatewayToken: credentials.access, organizationId };
	}
}

export async function selectKiloOrganization(
	token: string,
	callbacks: Partial<Pick<OAuthLoginCallbacks, "onProgress" | "onSelect">>,
): Promise<string | undefined> {
	let profile: KiloProfile;
	try {
		callbacks.onProgress?.("Fetching Kilo profile...");
		profile = await fetchKiloProfile(token);
	} catch (error) {
		console.warn(
			"[kilo] Failed to fetch profile for organization selection:",
			error instanceof Error ? error.message : error,
		);
		return getEnvOrganizationId();
	}

	const organizations = profile.organizations ?? [];
	const envOrganizationId = getEnvOrganizationId();
	if (envOrganizationId && organizations.some((org) => org.id === envOrganizationId)) {
		return envOrganizationId;
	}
	if (!callbacks.onSelect || organizations.length === 0) {
		return envOrganizationId;
	}

	const selected = await callbacks.onSelect({
		message: "Select Kilo account",
		options: [
			{ id: "personal", label: "Personal Account" },
			...organizations.map((org) => ({
				id: org.id,
				label: `${org.name}${org.role ? ` (${org.role})` : ""}`,
			})),
		],
	});

	if (!selected || selected === "personal") return undefined;
	return selected;
}
