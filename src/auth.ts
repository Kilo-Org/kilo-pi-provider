import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	watch,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import Type from "typebox";
import Value from "typebox/value";
import { fetchKiloProfile, type KiloAccess, type KiloProfile } from "./api.ts";

export type { KiloAccess } from "./api.ts";

/** The UTS issuer that signs in every Kilo client. */
const UTS_ISSUER = "https://uts.kiloapps.io";
/** The dedicated first-party public client UTS registers for Pi: device grant and DPoP. */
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
const ACCESS_VALIDITY_MARGIN_MS = 60_000;
const MAX_TRANSIENT_RETRIES = 2;
const REFRESH_TOKEN_PATTERN = "^kilo_rt_[A-Za-z0-9_-]{65}$";
const DEVICE_KEY_PATTERN = "^[A-Za-z0-9_-]+$";
/** A login's grant is abandoned only after the device code and commit window have passed. */
const GRANT_PENDING_GRACE_MS = 15 * 60_000;
/** A grant this process issued is abandoned sooner: Pi commits right after login returns. */
const LOCAL_PENDING_GRACE_MS = 60_000;
const GRANT_STATE_FILE = "kilo-uts-grants.json";
const GRANT_RECONCILE_INTERVAL_MS = 5000;
const GRANT_LOCK_RETRY_MS = 50;
const GRANT_LOCK_TIMEOUT_MS = 2000;
const GRANT_LOCK_STALE_MS = 30_000;
const GRANT_LOCK_HEARTBEAT_MS = 5_000;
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

const GrantRecord = Type.Object(
	{ grantId: Type.String({ minLength: 1 }), refresh: RefreshToken },
	{ additionalProperties: true },
);
type GrantRecord = Type.Static<typeof GrantRecord>;

const PendingGrant = Type.Object(
	{ grantId: Type.String({ minLength: 1 }), refresh: RefreshToken, since: Type.Number() },
	{ additionalProperties: true },
);
type PendingGrant = Type.Static<typeof PendingGrant>;

const GrantState = Type.Object(
	{
		version: Type.Literal(1),
		pending: Type.Array(PendingGrant),
		active: Type.Optional(GrantRecord),
		revoke: Type.Array(GrantRecord),
	},
	{ additionalProperties: true },
);
type GrantState = Type.Static<typeof GrantState>;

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

export function getAgentDir(): string {
	const configured = process.env.PI_CODING_AGENT_DIR;
	if (!configured) return join(homedir(), ".pi", "agent");
	if (configured === "~") return homedir();
	if (configured.startsWith("~/")) return join(homedir(), configured.slice(2));
	return configured;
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

function grantStatePath(): string {
	return join(getAgentDir(), GRANT_STATE_FILE);
}

function emptyGrantState(): GrantState {
	return { version: 1, pending: [], revoke: [] };
}

/** The journal, or undefined when it exists but cannot be read: never overwrite that case. */
function readGrantState(): GrantState | undefined {
	try {
		const path = grantStatePath();
		if (!existsSync(path)) return emptyGrantState();
		return Value.Decode(GrantState, JSON.parse(readFileSync(path, "utf8")));
	} catch (error) {
		if (errorCode(error, "ENOENT")) return emptyGrantState();
		console.warn("[kilo] Failed to read the Kilo sign-in state:", error instanceof Error ? error.message : error);
		return undefined;
	}
}

/** Writes the state through a same-directory temp file: a reader sees the old or the new file. */
function writeGrantState(state: GrantState): void {
	const path = grantStatePath();
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
		chmodSync(temporary, 0o600);
		renameSync(temporary, path);
		chmodSync(path, 0o600);
	} finally {
		rmSync(temporary, { force: true });
	}
}

interface GrantLockOwner {
	pid: number;
	token: string;
}

function readLockOwner(path: string): GrantLockOwner | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (typeof parsed !== "object" || parsed === null) return undefined;
		if (!("pid" in parsed) || !("token" in parsed)) return undefined;
		const { pid, token } = parsed;
		return typeof pid === "number" && typeof token === "string" ? { pid, token } : undefined;
	} catch {
		return undefined;
	}
}

/** EPERM means the process exists but belongs to another user; only ESRCH proves it is gone. */
function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return !errorCode(error, "ESRCH");
	}
}

interface HeldGrantLock {
	path: string;
	/** The unique hard link kept as ownership proof; the lock is another link to this inode. */
	ownerPath: string;
	token: string;
	ino: number;
	dev: number;
}

function releaseGrantLock(lock: HeldGrantLock): void {
	try {
		const current = statSync(lock.path);
		if (current.ino !== lock.ino || current.dev !== lock.dev) return;
		if (readLockOwner(lock.path)?.token !== lock.token) return;
		unlinkSync(lock.path);
	} catch {
		// A reclaimer proved this lock stale and removed it; the path may now be another's.
	} finally {
		rmSync(lock.ownerPath, { force: true });
	}
}

function reclaimStaleGrantLock(path: string): void {
	let mtime: number;
	try {
		mtime = statSync(path).mtimeMs;
	} catch {
		return;
	}
	if (Date.now() - mtime <= GRANT_LOCK_STALE_MS) return;
	const owner = readLockOwner(path);
	// A live owner is never reclaimed, even when it is slow; only a dead pid or an unreadable
	// owner (a process that died between creating the inode and writing it) is reclaimable.
	if (owner !== undefined && processAlive(owner.pid)) return;
	try {
		const before = statSync(path);
		if (owner !== undefined && readLockOwner(path)?.token !== owner.token) return;
		const current = statSync(path);
		if (current.ino !== before.ino || current.dev !== before.dev) return;
		unlinkSync(path);
	} catch {
		// Another reclaimer won, or a new owner linked its own inode; leave that lock alone.
	}
}

async function acquireGrantLock(): Promise<() => void> {
	const path = `${grantStatePath()}.lock`;
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const deadline = Date.now() + GRANT_LOCK_TIMEOUT_MS;
	for (;;) {
		const token = randomUUID();
		const ownerPath = `${path}.owner.${process.pid}.${token}`;
		writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, token } satisfies GrantLockOwner), {
			mode: 0o600,
		});
		try {
			// link(2) is atomic and fails with EEXIST instead of overwriting another writer's lock.
			linkSync(ownerPath, path);
		} catch (error) {
			rmSync(ownerPath, { force: true });
			if (!errorCode(error, "EEXIST")) throw error;
			reclaimStaleGrantLock(path);
			if (Date.now() >= deadline) throw new KiloAuthError("Kilo sign-in is busy. Please try again.");
			await abortableSleep(GRANT_LOCK_RETRY_MS);
			continue;
		}
		const info = statSync(ownerPath);
		const heartbeat = setInterval(() => {
			try {
				const now = new Date();
				utimesSync(ownerPath, now, now);
			} catch {
				// The lock was reclaimed; the next release finds another inode and does nothing.
			}
		}, GRANT_LOCK_HEARTBEAT_MS);
		heartbeat.unref?.();
		const lock: HeldGrantLock = { path, ownerPath, token, ino: info.ino, dev: info.dev };
		return () => {
			clearInterval(heartbeat);
			releaseGrantLock(lock);
		};
	}
}

type StateChange = { next: GrantState; changed: boolean };

async function updateGrantState(change: (state: GrantState) => StateChange): Promise<void> {
	const release = await acquireGrantLock();
	try {
		const current = readGrantState();
		if (current === undefined) {
			throw new KiloAuthError("Kilo sign-in state is unavailable. Please try again.");
		}
		const { next, changed } = change(current);
		if (changed) writeGrantState(next);
	} finally {
		release();
	}
}

function mergeGrants(...groups: readonly (readonly GrantRecord[])[]): GrantRecord[] {
	const seen = new Set<string>();
	const merged: GrantRecord[] = [];
	for (const group of groups) {
		for (const grant of group) {
			const key = `${grant.grantId}|${grant.refresh}`;
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push({ grantId: grant.grantId, refresh: grant.refresh });
		}
	}
	return merged;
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
		const code = await readErrorCode(response);
		throw new KiloAuthError(failureMessage(response.status, code), {
			status: response.status,
			code,
			retryAfterMs: retryAfterMs(response.headers.get("Retry-After")),
			retryable: code === "temporarily_unavailable" || response.status >= 500,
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
	const deliveredRefresh = refreshTokenOf(payload);
	try {
		return Value.Decode(TokenResponse, payload);
	} catch {
		// The grant may be live even when the token envelope is not: let the caller revoke it.
		throw new KiloAuthError("Kilo returned an invalid sign-in response. Please try again.", {
			...(deliveredRefresh === undefined ? {} : { refreshToken: deliveredRefresh }),
		});
	}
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
	try {
		const claims: unknown = JSON.parse(Buffer.from(segments[1] ?? "", "base64url").toString("utf8"));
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

async function removeRevoke(grantId: string, refresh: string): Promise<void> {
	await updateGrantState((state) => {
		const revoke = state.revoke.filter((entry) => entry.grantId !== grantId || entry.refresh !== refresh);
		return { next: { ...state, revoke }, changed: revoke.length !== state.revoke.length };
	});
}

/** Grants this process issued; a shutdown may treat one as abandoned without the long grace. */
const locallyIssuedGrantIds = new Set<string>();

/** Records a minted grant as pending until Pi commits it to auth.json. */
async function recordNewGrant(refresh: string): Promise<void> {
	const grantId = refreshGrantId(refresh);
	if (grantId === undefined) throw invalidResponse();
	locallyIssuedGrantIds.add(grantId);
	try {
		await updateGrantState((state) => {
			// Under the lock, so the queued predecessor is the credential Pi holds right now.
			const previous = readStoredKiloCredentials();
			const previousGrantId = previous ? refreshGrantId(previous.refresh) : undefined;
			const pending = state.pending.filter((entry) => entry.grantId !== grantId);
			pending.push({ grantId, refresh, since: Date.now() });
			const revoke = [...state.revoke];
			if (previous && previousGrantId && previousGrantId !== grantId) {
				revoke.push({ grantId: previousGrantId, refresh: previous.refresh });
			}
			return {
				next: {
					version: 1,
					pending,
					...(state.active ? { active: state.active } : {}),
					revoke: mergeGrants(revoke),
				},
				changed: true,
			};
		});
	} catch (error) {
		console.warn("[kilo] Failed to record the Kilo sign-in grant:", error instanceof Error ? error.message : error);
		throw new KiloAuthError("Kilo sign-in could not be recorded. Please try again.");
	}
}

/** Queues a grant the login issued but will never hand to Pi, then revokes it now. */
async function discardGrant(refresh: string): Promise<void> {
	const grantId = refreshGrantId(refresh);
	if (grantId === undefined) return;
	locallyIssuedGrantIds.delete(grantId);
	try {
		await updateGrantState((state) => ({
			next: {
				version: 1,
				pending: state.pending.filter((entry) => entry.grantId !== grantId),
				...(state.active ? { active: state.active } : {}),
				revoke: mergeGrants([...state.revoke, { grantId, refresh }]),
			},
			changed: true,
		}));
	} catch (error) {
		console.warn(
			"[kilo] Failed to record the abandoned Kilo sign-in:",
			error instanceof Error ? error.message : error,
		);
	}
	try {
		await revokeGrant(refresh);
		await removeRevoke(grantId, refresh);
	} catch (error) {
		console.warn(
			"[kilo] Failed to revoke the abandoned Kilo sign-in:",
			error instanceof Error ? error.message : error,
		);
	}
}

let reconcileAt = 0;
let reconcileFlight: Promise<void> | undefined;

let revokeRetryTimer: ReturnType<typeof setTimeout> | undefined;
let revokeRetryDelay = REVOKE_RETRY_BASE_MS;

function pendingRevocations(): number {
	return readGrantState()?.revoke.length ?? 0;
}

function clearRevokeRetry(): void {
	if (revokeRetryTimer === undefined) return;
	clearTimeout(revokeRetryTimer);
	revokeRetryTimer = undefined;
}

/** A queued revocation the issuer could not take yet is retried while Pi idles, with backoff. */
function scheduleRevokeRetry(): void {
	if (revokeRetryTimer !== undefined) return;
	revokeRetryTimer = setTimeout(() => {
		revokeRetryTimer = undefined;
		void reconcileKiloGrants({ force: true });
	}, revokeRetryDelay);
	revokeRetryTimer.unref?.();
	revokeRetryDelay = Math.min(revokeRetryDelay * 2, REVOKE_RETRY_MAX_MS);
}

/**
 * Reconciles the recorded grants with Pi's credential store: a pending grant commits when Pi
 * stored it, a credential that disappeared is revoked, and queued revocations are retried until
 * UTS confirms them. A grant that is still stored is never revoked, and an unreadable auth.json
 * is treated as unknown rather than as a sign-out. Background callers never see a rejection.
 */
export function reconcileKiloGrants(options: { force?: boolean; local?: boolean } = {}): Promise<void> {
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
			} else {
				revokeRetryDelay = REVOKE_RETRY_BASE_MS;
				clearRevokeRetry();
			}
		})
		.catch((error: unknown) => {
			console.warn("[kilo] Failed to reconcile Kilo sign-ins:", error instanceof Error ? error.message : error);
			if (pendingRevocations() > 0) scheduleRevokeRetry();
		})
		.finally(() => {
			if (reconcileFlight === flight) reconcileFlight = undefined;
		});
	reconcileFlight = flight;
	return flight;
}

async function reconcileOnce(options: { local?: boolean }): Promise<void> {
	let candidates: GrantRecord[] = [];
	await updateGrantState((state) => {
		// Read Pi's file under the journal lock: a snapshot taken while waiting could predate
		// a credential another Pi just committed.
		const storedState = readStoredKiloState();
		if (storedState.status === "unreadable") return { next: state, changed: false };
		const stored = storedState.status === "present" ? storedState.credential : undefined;
		const storedGrantId = stored ? refreshGrantId(stored.refresh) : undefined;
		const storedGrant = stored && storedGrantId ? { grantId: storedGrantId, refresh: stored.refresh } : undefined;
		const now = Date.now();
		let changed = false;
		const pending: PendingGrant[] = [];
		const revoke = [...state.revoke];
		let active = state.active;
		for (const entry of state.pending) {
			const local = locallyIssuedGrantIds.has(entry.grantId);
			const abandoned =
				now - entry.since > GRANT_PENDING_GRACE_MS ||
				(local && (options.local === true || now - entry.since > LOCAL_PENDING_GRACE_MS));
			if (storedGrant && entry.grantId === storedGrant.grantId) {
				// The pending grant commits: the grant it displaced is now revocable.
				if (active !== undefined && active.grantId !== entry.grantId) revoke.push(active);
				active = { grantId: entry.grantId, refresh: entry.refresh };
				changed = true;
			} else if (abandoned) {
				revoke.push({ grantId: entry.grantId, refresh: entry.refresh });
				changed = true;
			} else {
				pending.push(entry);
			}
		}
		if (active && active.grantId !== storedGrant?.grantId) {
			revoke.push(active);
			active = undefined;
			changed = true;
		}
		if (!active && storedGrant) {
			active = storedGrant;
			changed = true;
		}
		const nextRevoke = mergeGrants(revoke);
		if (nextRevoke.length !== revoke.length) changed = true;
		const next: GrantState = {
			version: 1,
			pending,
			...(active ? { active } : {}),
			revoke: nextRevoke,
		};
		candidates = nextRevoke.filter(
			(entry) =>
				entry.grantId !== storedGrant?.grantId &&
				entry.grantId !== active?.grantId &&
				!pending.some((pendingEntry) => pendingEntry.grantId === entry.grantId),
		);
		return { next, changed };
	});
	for (const entry of candidates) {
		try {
			await revokeGrant(entry.refresh);
		} catch (error) {
			console.warn("[kilo] Failed to revoke the Kilo sign-in:", error instanceof Error ? error.message : error);
			continue;
		}
		await removeRevoke(entry.grantId, entry.refresh);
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
	let backoff = interval;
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
			if (error.refreshToken !== undefined) {
				await discardGrant(error.refreshToken);
			}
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

		const refresh = response.refresh_token;
		if (refresh === undefined) {
			throw new KiloAuthError("Kilo did not issue a refresh grant. Please try again.");
		}
		if (response.refresh_token_expires_in === undefined) {
			// The grant is live even though its lifetime is missing: do not leak it.
			await discardGrant(refresh);
			throw new KiloAuthError("Kilo did not issue a refresh grant. Please try again.");
		}
		try {
			return { refresh, ...selectTokens(response, refresh) };
		} catch (error) {
			// The refresh token is valid even when a signed access token is not: do not leak the grant.
			await discardGrant(refresh);
			throw error;
		}
	}
}

export async function loginKilo(callbacks: OAuthLoginCallbacks): Promise<KiloCredentials> {
	callbacks.onProgress?.("Starting Kilo sign-in...");
	const device = await startDeviceAuthorization(callbacks.signal);
	callbacks.onAuth({
		url: device.verification_uri,
		instructions: `Enter code: ${device.user_code}`,
	});
	callbacks.onDeviceCode({
		userCode: device.user_code,
		verificationUri: device.verification_uri,
		intervalSeconds: device.interval ?? DEFAULT_POLL_INTERVAL_MS / 1000,
		expiresInSeconds: device.expires_in,
	});
	callbacks.onProgress?.("Waiting for browser authorization...");
	const key = createDeviceKey();
	let minted: CompletedLogin | undefined;
	try {
		minted = await pollDeviceAuthorization(device, key, callbacks);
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
		await recordNewGrant(credentials.refresh);
		return credentials;
	} catch (error) {
		if (minted) await discardGrant(minted.refresh);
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
