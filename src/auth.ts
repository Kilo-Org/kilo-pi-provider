import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	type KeyObject,
	randomUUID,
	sign,
} from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	watch,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import Type from "typebox";
import Value from "typebox/value";
import { fetchKiloProfile, type KiloAccess, type KiloProfile } from "./api.ts";
import { runLoopbackLogin } from "./loopback.ts";

export type { KiloAccess } from "./api.ts";

/** The UTS issuer that signs in every Kilo client. */
const UTS_ISSUER = "https://uts.kiloapps.io";
/** The dedicated first-party public client UTS registers for Pi's DPoP-bound grants. */
const UTS_CLIENT_ID = "kilo-pi";
const PROFILE_SCOPE = "kilo-api:profile.read";
const GATEWAY_SCOPE = "kilo-gateway:inference";
const PROFILE_AUDIENCE = "kilo-api";
const GATEWAY_AUDIENCE = "kilo-gateway";
const GRANT_SCOPES = `${PROFILE_SCOPE} ${GATEWAY_SCOPE}`;
const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const DEFAULT_POLL_INTERVAL_MS = 5000;
const SLOW_DOWN_MS = 5000;
const MAX_BACKOFF_MS = 60_000;
const HTTP_TIMEOUT_MS = 10_000;
const REDEMPTION_WINDOW_MS = 45_000;
const ACCESS_VALIDITY_MARGIN_MS = 60_000;
const MAX_TRANSIENT_RETRIES = 2;
const REFRESH_TOKEN_PATTERN = "^kilo_rt_[A-Za-z0-9_-]{65}$";
const DEVICE_KEY_PATTERN = "^[A-Za-z0-9_-]+$";
/** A login's grant is abandoned only after the sign-in and commit window have passed. */
const GRANT_PENDING_GRACE_MS = 15 * 60_000;
/** A grant this process issued is abandoned sooner: Pi commits right after login returns. */
const LOCAL_PENDING_GRACE_MS = 60_000;
const GRANT_DIRECTORY = "kilo-grants";
const GRANT_RECONCILE_INTERVAL_MS = 5000;
const REVOKE_RETRY_BASE_MS = 30_000;
const REVOKE_RETRY_MAX_MS = 15 * 60_000;

/** A UTS device key is a P-256 private key in PKCS#8 DER, base64url-encoded. */
const DeviceKey = Type.String({ pattern: DEVICE_KEY_PATTERN });
const RefreshToken = Type.String({ pattern: REFRESH_TOKEN_PATTERN });

const KiloCredentialFields = Type.Object(
	{
		refresh: RefreshToken,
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

const GrantFile = Type.Object(
	{
		version: Type.Literal(1),
		grantId: Type.String({ minLength: 1 }),
		refresh: RefreshToken,
		state: Type.Union([Type.Literal("pending"), Type.Literal("active"), Type.Literal("revoke")]),
		since: Type.Optional(Type.Number()),
	},
	{ additionalProperties: true },
);
type GrantFile = Type.Static<typeof GrantFile>;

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
		refresh_token: Type.Optional(RefreshToken),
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
	/** A refresh token the issuer delivered even though the rest of the response was unusable. */
	readonly refreshToken: string | undefined;

	constructor(
		message: string,
		details: {
			status?: number;
			code?: string;
			retryAfterMs?: number;
			retryable?: boolean;
			refreshToken?: string;
		} = {},
	) {
		super(message);
		this.name = "KiloAuthError";
		this.status = details.status ?? 0;
		this.code = details.code;
		this.retryAfterMs = details.retryAfterMs ?? 0;
		this.retryable = details.retryable === true;
		this.refreshToken = details.refreshToken;
	}
}

const INVALID_CREDENTIAL_MESSAGE = "Kilo sign-in uses an outdated credential. Run /login kilo to sign in again.";

function invalidResponse(): KiloAuthError {
	return new KiloAuthError("Kilo returned an invalid sign-in response. Please try again.");
}

function invalidCredential(): KiloAuthError {
	return new KiloAuthError(INVALID_CREDENTIAL_MESSAGE);
}

function temporarilyUnavailable(): KiloAuthError {
	return new KiloAuthError("Kilo sign-in is temporarily unavailable. Please try again.", { retryable: true });
}

function errorCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

export function getEnvOrganizationId(): string | undefined {
	return process.env.KILO_ORG_ID || process.env.KILOCODE_ORGANIZATION_ID;
}

/**
 * Calls `onChange` when Pi's auth.json changes, so a sign-out in an idle window still reaches
 * UTS. The watcher and its debounce timer never keep the process alive; the returned function
 * stops both.
 */
export function watchKiloCredentials(onChange: () => void): () => void {
	let watcher: ReturnType<typeof watch> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const schedule = (): void => {
		if (timer !== undefined) return;
		timer = setTimeout(() => {
			timer = undefined;
			onChange();
		}, 200);
		timer.unref?.();
	};
	try {
		watcher = watch(getAgentDir(), { persistent: false }, (_event, filename) => {
			const name = filename === null ? null : String(filename);
			if (name === null || name === "auth.json") schedule();
		});
		// A removed agent directory closes the watcher; its error must not reach the host.
		watcher.on("error", () => {
			try {
				watcher?.close();
			} catch {
				// Already closed.
			}
		});
		watcher.unref?.();
	} catch (error) {
		console.warn("[kilo] Failed to watch Kilo sign-ins:", error instanceof Error ? error.message : error);
	}
	return () => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
		try {
			watcher?.close();
		} catch {
			// The watcher was already closed with the process.
		}
	};
}

function parseCredential(value: unknown): KiloCredentialFields | undefined {
	try {
		return Value.Decode(KiloCredentialFields, value);
	} catch {
		return undefined;
	}
}

/** What auth.json says about the Kilo credential: absent, present, or unreadable right now. */
export type StoredKiloState =
	| { status: "missing" }
	| { status: "present"; credential?: KiloCredentials }
	| { status: "unreadable" };

export function readStoredKiloState(): StoredKiloState {
	const authPath = join(getAgentDir(), "auth.json");
	let text: string;
	try {
		text = readFileSync(authPath, "utf8");
	} catch (error) {
		return errorCode(error, "ENOENT") ? { status: "missing" } : { status: "unreadable" };
	}
	let auth: Type.Static<typeof AuthFile>;
	try {
		auth = Value.Decode(AuthFile, JSON.parse(text));
	} catch {
		// A truncated file mid-write is unknown, not a sign-out.
		return { status: "unreadable" };
	}
	if (auth.kilo?.type !== "oauth") return { status: "present" };
	const credential = parseCredential(auth.kilo);
	return { status: "present", ...(credential ? { credential } : {}) };
}

export function readStoredKiloCredentials(): KiloCredentials | undefined {
	const state = readStoredKiloState();
	return state.status === "present" ? state.credential : undefined;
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

/** Each grant lives in its own immutable file: no shared journal, no read-modify-write lock. */
function grantFilesDir(): string {
	return join(getAgentDir(), GRANT_DIRECTORY);
}

function isSafeGrantId(grantId: string): boolean {
	return grantId.length > 0 && !grantId.includes("/") && !grantId.includes("\\") && !grantId.includes("\0");
}

function grantFilePath(grantId: string): string {
	if (!isSafeGrantId(grantId)) throw new Error("Invalid Kilo grant id.");
	return join(grantFilesDir(), `${grantId}.json`);
}

function readGrantFiles(): GrantFile[] {
	let names: string[];
	try {
		names = readdirSync(grantFilesDir());
	} catch (error) {
		if (errorCode(error, "ENOENT")) return [];
		// A temporary I/O failure must reach the caller so it arms a retry, not look empty.
		throw error;
	}
	const grants: GrantFile[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		let text: string;
		try {
			text = readFileSync(join(grantFilesDir(), name), "utf8");
		} catch (error) {
			// A grant can be removed between readdir and read; anything else is a real I/O failure.
			if (errorCode(error, "ENOENT")) continue;
			throw error;
		}
		try {
			const parsed: unknown = JSON.parse(text);
			const grant = Value.Decode(GrantFile, parsed);
			if (name !== `${grant.grantId}.json` || refreshGrantId(grant.refresh) !== grant.grantId) {
				console.warn("[kilo] Ignoring a Kilo grant file whose id does not match its token:", name);
				continue;
			}
			grants.push(grant);
		} catch {
			console.warn("[kilo] Ignoring an unreadable Kilo grant file:", name);
		}
	}
	return grants;
}

/** Writes one grant through a same-directory temp file and an atomic rename. */
function writeGrantFile(grant: GrantFile): void {
	if (refreshGrantId(grant.refresh) !== grant.grantId) throw new Error("Invalid Kilo grant file.");
	mkdirSync(grantFilesDir(), { recursive: true, mode: 0o700 });
	const path = grantFilePath(grant.grantId);
	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, JSON.stringify(grant), { mode: 0o600 });
		chmodSync(temporary, 0o600);
		renameSync(temporary, path);
		chmodSync(path, 0o600);
	} finally {
		rmSync(temporary, { force: true });
	}
}

function removeGrantFile(grantId: string): void {
	rmSync(grantFilePath(grantId), { force: true });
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

function publicDeviceJwk(privateKey: KeyObject): Type.Static<typeof PublicJwk> {
	try {
		return Value.Decode(PublicJwk, createPublicKey(privateKey).export({ format: "jwk" }));
	} catch {
		throw invalidCredential();
	}
}

/** A DPoP proof for one POST to `url`, signed with the device key. */
export function dpopProof(key: string, url: string): string {
	const privateKey = devicePrivateKey(key);
	const jwk = publicDeviceJwk(privateKey);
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
	const abort = () => {
		clearTimeout(timeout);
		reject(new Error("Login cancelled"));
	};
	signal?.addEventListener("abort", abort, { once: true });
	return promise.finally(() => signal?.removeEventListener("abort", abort));
}

function retryAfterMs(value: string | null): number {
	if (!value) return 0;
	const milliseconds = /^\d+$/u.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
	return Number.isNaN(milliseconds) ? 0 : Math.max(0, milliseconds);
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
		const response = await fetch(url, {
			method: "POST",
			headers,
			body,
			signal: requestSignal,
			// A credential-bearing POST never follows a redirect to another origin.
			redirect: "manual",
		});
		if (response.status >= 300 && response.status < 400) {
			throw new KiloAuthError("Kilo sign-in was redirected. Please try again.");
		}
		return response;
	} catch (error) {
		if (signal?.aborted) throw error;
		if (error instanceof KiloAuthError) throw error;
		if (error instanceof Error && error.name === "TimeoutError") throw temporarilyUnavailable();
		throw temporarilyUnavailable();
	}
}

/** Replays a request the issuer marked transient, honoring its Retry-After. */
async function withTransientRetry<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	for (let attempt = 0; ; attempt += 1) {
		try {
			return await run();
		} catch (error) {
			if (!(error instanceof KiloAuthError) || !error.retryable) throw error;
			if (attempt >= MAX_TRANSIENT_RETRIES) throw temporarilyUnavailable();
			const backoff = Math.max(1000 * 2 ** attempt, error.retryAfterMs);
			await abortableSleep(Math.min(backoff, MAX_BACKOFF_MS), signal);
		}
	}
}

async function requestTokens(body: URLSearchParams, key: string, signal?: AbortSignal): Promise<TokenResponse> {
	const response = await postForm("/token", body, key, signal);
	if (!response.ok) {
		const payload: unknown = await response.json().catch(() => undefined);
		const code = Value.Check(OAuthFailure, payload) ? payload.error : undefined;
		const refreshToken = refreshTokenOf(payload);
		throw new KiloAuthError(failureMessage(response.status, code), {
			status: response.status,
			code,
			retryAfterMs: retryAfterMs(response.headers.get("Retry-After")),
			retryable: refreshToken === undefined && (code === "temporarily_unavailable" || response.status >= 500),
			refreshToken,
		});
	}
	let payload: unknown;
	try {
		payload = await response.json();
	} catch (error) {
		if (signal?.aborted) throw error;
		if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
			throw temporarilyUnavailable();
		}
		throw invalidResponse();
	}
	if (Value.Check(TokenResponse, payload)) return payload;
	// Keep the delivered refresh even when the rest of the response fails validation.
	throw new KiloAuthError("Kilo returned an invalid sign-in response. Please try again.", {
		refreshToken: refreshTokenOf(payload),
	});
}

/** A delivered refresh token the whole response schema cannot vouch for. */
function refreshTokenOf(payload: unknown): string | undefined {
	if (typeof payload !== "object" || payload === null || !("refresh_token" in payload)) return undefined;
	const value = payload.refresh_token;
	return typeof value === "string" && Value.Check(RefreshToken, value) ? value : undefined;
}

function decodeClaims(token: string): AccessTokenClaims {
	const segments = token.split(".");
	if (segments.length !== 3 || segments.some((segment) => segment.length === 0)) throw invalidResponse();
	let claims: unknown;
	try {
		claims = JSON.parse(Buffer.from(segments[1] ?? "", "base64url").toString("utf8"));
	} catch {
		throw invalidResponse();
	}
	if (!Value.Check(AccessTokenClaims, claims)) throw invalidResponse();
	return claims;
}

/** The grant id a first-party refresh token names, which every access token repeats as `sid`. */
function refreshGrantId(refresh: string): string | undefined {
	const bytes = Buffer.from(refresh.slice("kilo_rt_".length, "kilo_rt_".length + 22), "base64url");
	if (bytes.length !== 16) return undefined;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface MintedAccess {
	/** The Kilo API token: personal profile, usage and balance. */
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
		profileClaims.aud === PROFILE_AUDIENCE &&
		gatewayClaims.aud === GATEWAY_AUDIENCE &&
		profileClaims.scope === PROFILE_SCOPE &&
		gatewayClaims.scope === GATEWAY_SCOPE &&
		!("org" in profileClaims) &&
		!("org" in gatewayClaims) &&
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
				retryAfterMs: retryAfterMs(response.headers.get("Retry-After")),
				retryable: response.status >= 500,
			});
		}
	}, signal);
}

/** Grants this process issued; a shutdown may treat one as abandoned without the long grace. */
const locallyIssuedGrantIds = new Set<string>();

function findPreparingGrant(refresh: string): GrantFile | undefined {
	const grantId = refreshGrantId(refresh);
	if (grantId === undefined) return;
	try {
		const grant: unknown = JSON.parse(readFileSync(grantFilePath(grantId), "utf8"));
		if (
			Value.Check(GrantFile, grant) &&
			grant.refresh === refresh &&
			grant.grantId === grantId &&
			grant.state === "pending"
		) {
			return grant;
		}
	} catch (error) {
		if (!errorCode(error, "ENOENT") && !(error instanceof SyntaxError)) throw error;
	}
}

function recordNewGrant(refresh: string, phase: "preparing" | "handoff"): void {
	const grantId = refreshGrantId(refresh);
	if (grantId === undefined) throw invalidResponse();
	try {
		if (phase === "handoff") {
			const previous = readStoredKiloCredentials();
			const previousGrantId = previous ? refreshGrantId(previous.refresh) : undefined;
			if (previous && previousGrantId && previousGrantId !== grantId) {
				writeGrantFile({ version: 1, grantId: previousGrantId, refresh: previous.refresh, state: "revoke" });
			}
		}
		writeGrantFile({ version: 1, grantId, refresh, state: "pending", since: Date.now() });
		if (phase === "handoff") {
			locallyIssuedGrantIds.add(grantId);
			armPendingExpiry(LOCAL_PENDING_GRACE_MS + 1);
		}
	} catch (error) {
		console.warn("[kilo] Failed to record the Kilo sign-in grant:", error instanceof Error ? error.message : error);
		throw new KiloAuthError("Kilo sign-in could not be recorded. Please try again.");
	}
}

async function discardGrant(refresh: string, mode: "background" | "foreground"): Promise<void> {
	const grantId = refreshGrantId(refresh);
	if (grantId === undefined) return;
	locallyIssuedGrantIds.delete(grantId);
	try {
		writeGrantFile({ version: 1, grantId, refresh, state: "revoke" });
		if (mode === "background") {
			void reconcileKiloGrants({ force: true });
			return;
		}
	} catch (error) {
		console.warn(
			"[kilo] Failed to record the abandoned Kilo sign-in:",
			error instanceof Error ? error.message : error,
		);
	}
	const revoke = revokeGrant(refresh)
		.then(() => removeGrantFile(grantId))
		.catch((error: unknown) => {
			console.warn(
				"[kilo] Failed to revoke the abandoned Kilo sign-in:",
				error instanceof Error ? error.message : error,
			);
			if (existsSync(grantFilePath(grantId))) scheduleRevokeRetry();
		});
	if (mode === "foreground") await revoke;
}

interface PendingGrantRecovery {
	promise: Promise<void>;
	retain(): void;
}
const pendingGrantRecoveries = new Set<PendingGrantRecovery>();
let reconcileAt = 0;
let reconcileFlight: Promise<void> | undefined;
let revokeRetryTimer: ReturnType<typeof setTimeout> | undefined;
let revokeRetryAt = 0;
let revokeRetryDelay = REVOKE_RETRY_BASE_MS;
let pendingExpiryTimer: ReturnType<typeof setTimeout> | undefined;

/** Revocations that may run now: every queued grant except the one Pi stores right now. */
function pendingRevocations(): number {
	const stored = readStoredKiloCredentials();
	const storedGrantId = stored ? refreshGrantId(stored.refresh) : undefined;
	return readGrantFiles().filter((grant) => grant.state === "revoke" && grant.grantId !== storedGrantId).length;
}

type PendingExpiry = { status: "none" } | { status: "retry" } | { status: "at"; milliseconds: number };

/** How long until the earliest uncommitted pending grant reaches its abandonment grace. */
function nextPendingExpiry(): PendingExpiry {
	const storedState = readStoredKiloState();
	// An unreadable auth.json may hide a stored grant: back off, never schedule at 0 ms.
	if (storedState.status === "unreadable") return { status: "retry" };
	const stored = storedState.status === "present" ? storedState.credential : undefined;
	const storedGrantId = stored ? refreshGrantId(stored.refresh) : undefined;
	const now = Date.now();
	let earliest: number | undefined;
	for (const grant of readGrantFiles()) {
		if (grant.state !== "pending" || grant.grantId === storedGrantId) continue;
		const grace = locallyIssuedGrantIds.has(grant.grantId) ? LOCAL_PENDING_GRACE_MS : GRANT_PENDING_GRACE_MS;
		// +1 keeps the strict "past the grace" check true when the timer fires.
		const delay = Math.max(0, (grant.since ?? 0) + grace + 1 - now);
		earliest = earliest === undefined ? delay : Math.min(earliest, delay);
	}
	return earliest === undefined ? { status: "none" } : { status: "at", milliseconds: earliest };
}

function clearRevokeRetry(): void {
	if (revokeRetryTimer === undefined) return;
	clearTimeout(revokeRetryTimer);
	revokeRetryTimer = undefined;
	revokeRetryAt = 0;
}

function clearPendingExpiry(): void {
	if (pendingExpiryTimer === undefined) return;
	clearTimeout(pendingExpiryTimer);
	pendingExpiryTimer = undefined;
}

/** Wakes Pi for the earliest uncommitted pending grant's grace period. */
function armPendingExpiry(delayMs: number): void {
	if (pendingExpiryTimer !== undefined) clearTimeout(pendingExpiryTimer);
	pendingExpiryTimer = setTimeout(
		() => {
			pendingExpiryTimer = undefined;
			void reconcileKiloGrants({ force: true });
		},
		Math.max(0, delayMs),
	);
	pendingExpiryTimer.unref?.();
}

/** Runs a full pass after `delayMs`, keeping an already earlier scheduled pass. */
function scheduleReconcilePass(delayMs: number): void {
	const at = Date.now() + Math.max(0, delayMs);
	if (revokeRetryTimer !== undefined && revokeRetryAt <= at) return;
	clearRevokeRetry();
	revokeRetryAt = at;
	revokeRetryTimer = setTimeout(
		() => {
			revokeRetryTimer = undefined;
			revokeRetryAt = 0;
			void reconcileKiloGrants({ force: true });
		},
		Math.max(0, delayMs),
	);
	revokeRetryTimer.unref?.();
}

/** A queued revocation the issuer could not take yet is retried while Pi idles, with backoff. */
function scheduleRevokeRetry(): void {
	scheduleReconcilePass(revokeRetryDelay);
	revokeRetryDelay = Math.min(revokeRetryDelay * 2, REVOKE_RETRY_MAX_MS);
}

/**
 * Reconciles the recorded grants with Pi's credential store: a pending grant becomes active when
 * Pi stored it, a credential that disappeared is revoked, and queued revocations are retried
 * until UTS confirms them. Each grant is its own file, so concurrent Pi processes never share a
 * read-modify-write journal. A grant that is still stored is never revoked, and an unreadable
 * auth.json is treated as unknown rather than as a sign-out.
 */
export function reconcileKiloGrants(options: { force?: boolean; local?: boolean } = {}): Promise<void> {
	if (options.local && pendingGrantRecoveries.size > 0) {
		const entries = [...pendingGrantRecoveries];
		for (const entry of entries) entry.retain();
		return Promise.all(entries.map((entry) => entry.promise)).then(() => reconcileKiloGrants(options));
	}
	const run = async (): Promise<void> => {
		const inFlight = reconcileFlight;
		if (inFlight) {
			await inFlight;
			if (!options.force) return;
		}
		if (!options.force && Date.now() < reconcileAt) return;
		reconcileAt = Date.now() + GRANT_RECONCILE_INTERVAL_MS;
		await reconcileOnce(options);
	};
	const flight = run()
		.then(() => {
			if (pendingRevocations() > 0) {
				scheduleRevokeRetry();
				return;
			}
			revokeRetryDelay = REVOKE_RETRY_BASE_MS;
			const pendingExpiry = nextPendingExpiry();
			switch (pendingExpiry.status) {
				case "retry":
					clearPendingExpiry();
					scheduleRevokeRetry();
					break;
				case "none":
					clearRevokeRetry();
					clearPendingExpiry();
					break;
				case "at":
					clearRevokeRetry();
					armPendingExpiry(pendingExpiry.milliseconds);
					break;
			}
		})
		.catch((error: unknown) => {
			console.warn("[kilo] Failed to reconcile Kilo sign-ins:", error instanceof Error ? error.message : error);
			// A failed pass may have left pending work unseen: back off and try again regardless.
			scheduleRevokeRetry();
		})
		.finally(() => {
			if (reconcileFlight === flight) reconcileFlight = undefined;
		});
	reconcileFlight = flight;
	return flight;
}

async function reconcileOnce(options: { local?: boolean }): Promise<void> {
	const storedState = readStoredKiloState();
	// A read or parse failure (a mid-write truncation) proves nothing about the stored grant.
	if (storedState.status === "unreadable") return;
	const stored = storedState.status === "present" ? storedState.credential : undefined;
	const storedGrantId = stored ? refreshGrantId(stored.refresh) : undefined;
	const now = Date.now();
	const grants = readGrantFiles();
	const seen = new Set(grants.map((grant) => grant.grantId));
	for (const grant of grants) {
		if (grant.grantId === storedGrantId) {
			if (grant.state !== "active") writeGrantFile({ ...grant, state: "active" });
			continue;
		}
		if (grant.state === "active") {
			// The stored credential changed or vanished: this grant is now revocable.
			writeGrantFile({ ...grant, state: "revoke" });
			continue;
		}
		if (grant.state === "pending") {
			const since = grant.since ?? 0;
			const local = locallyIssuedGrantIds.has(grant.grantId);
			const abandoned =
				now - since > GRANT_PENDING_GRACE_MS ||
				(local && (options.local === true || now - since > LOCAL_PENDING_GRACE_MS));
			if (abandoned) writeGrantFile({ ...grant, state: "revoke" });
		}
	}
	if (storedGrantId && stored && !seen.has(storedGrantId)) {
		writeGrantFile({ version: 1, grantId: storedGrantId, refresh: stored.refresh, state: "active" });
	}
	for (const grant of readGrantFiles()) {
		if (grant.state !== "revoke") continue;
		// Never revoke on the pass's opening snapshot: a concurrent login may have just stored it.
		const current = readStoredKiloState();
		if (current.status === "unreadable") continue;
		if (current.status === "present" && current.credential) {
			if (refreshGrantId(current.credential.refresh) === grant.grantId) continue;
		}
		try {
			await revokeGrant(grant.refresh);
		} catch (error) {
			console.warn("[kilo] Failed to revoke the Kilo sign-in:", error instanceof Error ? error.message : error);
			continue;
		}
		removeGrantFile(grant.grantId);
	}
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

async function pollDeviceAuthorization(
	device: DeviceAuthorization,
	key: string,
	signal?: AbortSignal,
): Promise<TokenResponse> {
	const deadline = Date.now() + device.expires_in * 1000;
	let interval = (device.interval ?? DEFAULT_POLL_INTERVAL_MS / 1000) * 1000;
	let backoff = interval;
	let delay = interval;
	const body = new URLSearchParams({
		client_id: UTS_CLIENT_ID,
		grant_type: DEVICE_CODE_GRANT,
		device_code: device.device_code,
	});

	for (;;) {
		if (signal?.aborted) throw new Error("Login cancelled");
		if (Date.now() + delay >= deadline) {
			throw new KiloAuthError("Authentication timed out. Please try again.", { retryable: true });
		}
		await abortableSleep(delay, signal);
		signal?.throwIfAborted();

		try {
			return await requestTokens(body, key);
		} catch (error) {
			if (!(error instanceof KiloAuthError) || error.refreshToken !== undefined || signal?.aborted) throw error;
			if (error.code === "authorization_pending") {
				backoff = interval;
				delay = interval;
				continue;
			}
			if (error.code === "slow_down") {
				interval += SLOW_DOWN_MS;
				backoff = interval;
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
				backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
				delay = Math.max(backoff, error.retryAfterMs);
				continue;
			}
			throw error;
		}
	}
}

async function loginWithDeviceCode(key: string, callbacks: OAuthLoginCallbacks): Promise<TokenResponse> {
	const device = await startDeviceAuthorization(callbacks.signal);
	if (callbacks.signal?.aborted) throw new Error("Login cancelled");
	callbacks.onDeviceCode({
		userCode: device.user_code,
		verificationUri: device.verification_uri,
		intervalSeconds: device.interval ?? DEFAULT_POLL_INTERVAL_MS / 1000,
		expiresInSeconds: device.expires_in,
	});
	callbacks.onProgress?.("Waiting for browser authorization...");
	return pollDeviceAuthorization(device, key, callbacks.signal);
}

function useDeviceCode(): boolean {
	const env = process.env;
	return (
		env.KILO_DEVICE_AUTH === "1" ||
		env.KILO_DEVICE_AUTH?.toLowerCase() === "true" ||
		env.CI !== undefined ||
		!process.stdin.isTTY ||
		!process.stdout.isTTY ||
		env.SSH_CONNECTION !== undefined ||
		env.SSH_CLIENT !== undefined ||
		env.SSH_TTY !== undefined ||
		(process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY)
	);
}

function isRetryableCodeExchange(error: unknown): error is KiloAuthError {
	return (
		error instanceof KiloAuthError &&
		error.status === 503 &&
		error.code === "temporarily_unavailable" &&
		error.refreshToken === undefined
	);
}

function recoverCancelledCode(
	body: URLSearchParams,
	key: string,
	retryAt: number,
	deadline: number,
	attemptsUsed: number,
): void {
	let retained = false;
	let activeTimer: ReturnType<typeof setTimeout> | undefined;
	const entry: PendingGrantRecovery = {
		promise: Promise.resolve(),
		retain() {
			retained = true;
			activeTimer?.ref?.();
		},
	};
	entry.promise = (async () => {
		for (let attempt = attemptsUsed; attempt <= MAX_TRANSIENT_RETRIES && retryAt < deadline; attempt += 1) {
			const { promise, resolve } = Promise.withResolvers<void>();
			activeTimer = setTimeout(
				() => {
					activeTimer = undefined;
					resolve();
				},
				Math.max(0, retryAt - Date.now()),
			);
			if (!retained) activeTimer.unref?.();
			await promise;
			const remaining = deadline - Date.now();
			if (remaining <= 0) return;
			try {
				const { refresh_token } = await requestTokens(body, key, AbortSignal.timeout(remaining));
				if (refresh_token !== undefined) await discardGrant(refresh_token, "background");
				return;
			} catch (error) {
				if (error instanceof KiloAuthError) {
					if (error.refreshToken !== undefined) {
						await discardGrant(error.refreshToken, "background");
						return;
					}
					if (error.code === "invalid_grant") return;
				}
				if (!isRetryableCodeExchange(error)) throw error;
				retryAt = Date.now() + Math.max(1000 * (attempt + 1), error.retryAfterMs);
			}
		}
	})()
		.catch(() => console.warn("[kilo] Could not recover the cancelled Kilo sign-in."))
		.finally(() => {
			activeTimer = undefined;
			pendingGrantRecoveries.delete(entry);
		});
	pendingGrantRecoveries.add(entry);
}

async function redeemCode(
	code: string,
	redirectUri: string,
	verifier: string,
	key: string,
	signal?: AbortSignal,
): Promise<TokenResponse> {
	const deadline = Date.now() + REDEMPTION_WINDOW_MS;
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(temporarilyUnavailable()), REDEMPTION_WINDOW_MS);
	const body = new URLSearchParams({
		grant_type: "authorization_code",
		client_id: UTS_CLIENT_ID,
		code,
		redirect_uri: redirectUri,
		code_verifier: verifier,
	});
	try {
		for (let retries = 0; ; retries += 1) {
			signal?.throwIfAborted();
			timeout.signal.throwIfAborted();
			try {
				// UTS can mint before the response arrives; keep reading so cancellation can revoke the grant.
				return await requestTokens(body, key, timeout.signal);
			} catch (error) {
				if (!isRetryableCodeExchange(error) || retries === MAX_TRANSIENT_RETRIES) throw error;
				const delay = Math.max(1000 * (retries + 1), error.retryAfterMs);
				const retryAt = Date.now() + delay;
				if (retryAt >= deadline) throw error;
				try {
					if (signal?.aborted) throw error;
					await abortableSleep(delay, signal);
				} finally {
					// UTS can commit the grant before a signing failure. Only recovery, not login, survives cancellation.
					if (signal?.aborted) recoverCancelledCode(body, key, retryAt, deadline, retries + 1);
				}
			}
		}
	} finally {
		clearTimeout(timer);
	}
}

export async function loginKilo(
	callbacks: OAuthLoginCallbacks,
	prepare?: (credentials: KiloCredentials) => Promise<void>,
): Promise<KiloCredentials> {
	const { signal } = callbacks;
	let refresh: string | undefined;
	const acceptMint = (response: TokenResponse) => {
		refresh = response.refresh_token;
		if (signal?.aborted) throw new Error("Login cancelled");
		if (refresh === undefined || response.refresh_token_expires_in === undefined) {
			throw new KiloAuthError("Kilo did not issue a refresh grant. Please try again.");
		}
		const access = selectTokens(response, refresh);
		recordNewGrant(refresh, "preparing");
		return { refresh, ...access };
	};
	try {
		if (signal?.aborted) throw new Error("Login cancelled");
		callbacks.onProgress?.("Starting Kilo sign-in...");
		const key = createDeviceKey();
		let minted: (MintedAccess & { refresh: string }) | undefined;
		if (!useDeviceCode()) {
			const { crv, kty, x, y } = publicDeviceJwk(devicePrivateKey(key));
			const browser = await runLoopbackLogin(
				UTS_ISSUER,
				{
					client_id: UTS_CLIENT_ID,
					scope: GRANT_SCOPES,
					dpop_jkt: createHash("sha256").update(JSON.stringify({ crv, kty, x, y })).digest("base64url"),
				},
				callbacks,
				async (code, redirectUri, verifier) =>
					acceptMint(await redeemCode(code, redirectUri, verifier, key, signal)),
			);
			if (browser.kind === "completed") minted = browser.result;
		}
		if (signal?.aborted) throw new Error("Login cancelled");
		minted ??= acceptMint(await loginWithDeviceCode(key, callbacks));
		const organizationId = await selectKiloOrganization(minted.profileToken, callbacks);
		const credentials: KiloCredentials = {
			refresh: minted.refresh,
			access: minted.gatewayToken,
			apiAccess: minted.profileToken,
			dpopKey: key,
			expires: minted.expires,
			...(organizationId ? { accountId: organizationId } : {}),
		};
		if (signal?.aborted) throw new Error("Login cancelled");
		await prepare?.(credentials);
		if (signal?.aborted) throw new Error("Login cancelled");
		const grant = findPreparingGrant(credentials.refresh);
		if (!grant || grant.since === undefined || Date.now() - grant.since > GRANT_PENDING_GRACE_MS) {
			refresh = undefined;
			if (grant) await discardGrant(grant.refresh, "background");
			throw new KiloAuthError("Kilo sign-in expired before completion. Run /login kilo to sign in again.");
		}
		recordNewGrant(credentials.refresh, "handoff");
		return credentials;
	} catch (error) {
		refresh ??= error instanceof KiloAuthError ? error.refreshToken : undefined;
		if (refresh !== undefined) await discardGrant(refresh, signal?.aborted ? "background" : "foreground");
		if (signal?.aborted) throw new Error("Login cancelled");
		throw error;
	}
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

function isTerminalRefreshFailure(error: unknown): boolean {
	return error instanceof KiloAuthError && !error.retryable && error.status >= 400 && error.status < 500;
}

export async function refreshKiloToken(credentials: OAuthCredentials, signal?: AbortSignal): Promise<OAuthCredentials> {
	const stored = parseCredential(credentials);
	if (stored === undefined) throw new Error(INVALID_CREDENTIAL_MESSAGE);
	if (credentials.expires - Date.now() > ACCESS_VALIDITY_MARGIN_MS) return credentials;
	const minted = await refreshAccess(stored.refresh, stored.dpopKey, signal).catch((error: unknown) => {
		if (signal?.aborted) throw error;
		throw new Error(refreshFailureMessage(error));
	});
	return { ...credentials, access: minted.gatewayToken, apiAccess: minted.profileToken, expires: minted.expires };
}

/** The API key Pi sends to the provider; a legacy device-auth credential is refused here too. */
export function kiloApiKey(credentials: OAuthCredentials): string {
	void reconcileKiloGrants();
	const stored = parseCredential(credentials);
	if (stored === undefined) throw new Error(INVALID_CREDENTIAL_MESSAGE);
	return stored.access;
}

interface CachedAccess extends MintedAccess {
	refresh: string;
	/** The stored gateway token this mint answers for; a newer stored mint replaces it. */
	sourceAccess: string;
}

let cachedAccess: CachedAccess | undefined;

/** The three states a caller must tell apart: signed in, signed out, or UTS unavailable. */
export type KiloAccessState =
	| { status: "ok"; access: KiloAccess }
	| { status: "signed-out" }
	| { status: "unavailable" };

function utsAccess(organizationId: string | undefined, profileToken: string, gatewayToken: string): KiloAccess {
	return { apiToken: profileToken, gatewayToken, organizationId, kind: "uts" };
}

/**
 * The credentials for Kilo API reads and gateway inference. Minted access tokens live ten minutes,
 * so a stored pair close to expiry is refreshed here: Pi refreshes too, but only when a model
 * request needs a key, and the catalog and usage calls happen outside that path.
 */
export async function getKiloAccessState(signal?: AbortSignal): Promise<KiloAccessState> {
	void reconcileKiloGrants();
	const storedState = readStoredKiloState();
	const credentials = storedState.status === "present" ? storedState.credential : undefined;
	const organizationId = getEffectiveOrganizationId(credentials);
	if (credentials === undefined) {
		const token = process.env.KILO_API_KEY;
		if (token) {
			return {
				status: "ok",
				access: { apiToken: token, gatewayToken: token, organizationId, kind: "api-key" },
			};
		}
		return storedState.status === "unreadable" ? { status: "unavailable" } : { status: "signed-out" };
	}
	if (
		cachedAccess?.refresh === credentials.refresh &&
		cachedAccess.sourceAccess === credentials.access &&
		cachedAccess.expires - Date.now() > ACCESS_VALIDITY_MARGIN_MS
	) {
		return {
			status: "ok",
			access: utsAccess(organizationId, cachedAccess.profileToken, cachedAccess.gatewayToken),
		};
	}
	if (credentials.expires - Date.now() > ACCESS_VALIDITY_MARGIN_MS) {
		cachedAccess = {
			refresh: credentials.refresh,
			sourceAccess: credentials.access,
			profileToken: credentials.apiAccess,
			gatewayToken: credentials.access,
			expires: credentials.expires,
		};
		return {
			status: "ok",
			access: utsAccess(organizationId, credentials.apiAccess, credentials.access),
		};
	}
	try {
		const minted = await refreshAccess(credentials.refresh, credentials.dpopKey, signal);
		// Another Pi instance may have signed out or switched accounts while UTS answered.
		const latest = readStoredKiloState();
		if (latest.status !== "present" || latest.credential?.refresh !== credentials.refresh) {
			return latest.status === "unreadable" ? { status: "unavailable" } : { status: "signed-out" };
		}
		cachedAccess = { refresh: credentials.refresh, sourceAccess: credentials.access, ...minted };
		return {
			status: "ok",
			access: utsAccess(organizationId, minted.profileToken, minted.gatewayToken),
		};
	} catch (error) {
		if (signal?.aborted) return { status: "unavailable" };
		console.warn("[kilo] Failed to refresh Kilo sign-in:", refreshFailureMessage(error));
		if (isTerminalRefreshFailure(error)) return { status: "signed-out" };
		// A transient failure may hide a concurrent logout or account switch: recheck now.
		const latest = readStoredKiloState();
		if (latest.status !== "present" || latest.credential?.refresh !== credentials.refresh) {
			return latest.status === "unreadable" ? { status: "unavailable" } : { status: "signed-out" };
		}
		if (credentials.expires <= Date.now()) return { status: "unavailable" };
		return {
			status: "ok",
			access: utsAccess(organizationId, credentials.apiAccess, credentials.access),
		};
	}
}

export async function getKiloAccess(signal?: AbortSignal): Promise<KiloAccess | undefined> {
	const state = await getKiloAccessState(signal);
	return state.status === "ok" ? state.access : undefined;
}

export async function selectKiloOrganization(
	token: string,
	{ onProgress, onSelect, signal }: Partial<Pick<OAuthLoginCallbacks, "onProgress" | "onSelect" | "signal">>,
): Promise<string | undefined> {
	if (signal?.aborted) throw new Error("Login cancelled");
	onProgress?.("Fetching Kilo profile...");
	let profile: KiloProfile;
	try {
		profile = await fetchKiloProfile(token, signal);
	} catch (error) {
		if (signal?.aborted) throw new Error("Login cancelled");
		console.warn(
			"[kilo] Failed to fetch profile for organization selection:",
			error instanceof Error ? error.message : error,
		);
		return getEnvOrganizationId();
	}

	if (signal?.aborted) throw new Error("Login cancelled");
	const organizations = profile.organizations ?? [];
	const envOrganizationId = getEnvOrganizationId();
	if (envOrganizationId && organizations.some((org) => org.id === envOrganizationId)) {
		return envOrganizationId;
	}
	if (!onSelect || organizations.length === 0) {
		return envOrganizationId;
	}

	const options = [
		{ id: "personal", label: "Personal Account" },
		...organizations.map((org) => ({
			id: org.id,
			label: `${org.name}${org.role ? ` (${org.role})` : ""}`,
		})),
	];
	const cancelled = Promise.withResolvers<never>();
	const abort = () => cancelled.reject(new Error("Login cancelled"));
	signal?.addEventListener("abort", abort, { once: true });
	try {
		const selection = Promise.resolve().then(() => onSelect({ message: "Select Kilo account", options }));
		const selected = await Promise.race([selection, cancelled.promise]);
		if (signal?.aborted || selected === undefined) throw new Error("Login cancelled");
		if (selected === "personal") return undefined;
		if (!organizations.some((org) => org.id === selected)) throw new Error("Pi selected an unknown Kilo account.");
		return selected;
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}
