import Type from "typebox";
import Value from "typebox/value";
import type { OpenRouterModel } from "./models.ts";

/** The Kilo API (web app) origin: profile, usage and balance. */
export const KILO_API_BASE = process.env.KILO_API_URL || "https://api.kilo.ai";

/** Where a `KILO_API_URL` override sends gateway traffic: the web app rewrites `/api/gateway/*`. */
export function resolveGatewayBase(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.KILO_GATEWAY_URL?.replace(/\/+$/u, "");
	if (explicit) return explicit;
	const api = env.KILO_API_URL?.replace(/\/+$/u, "");
	if (api) return `${api}/api/gateway`;
	return "https://ai-gateway.kilo.ai/api/v1";
}

/** The AI gateway's canonical origin: model catalogs and inference for a `kilo-gateway` token. */
export const KILO_GATEWAY_BASE = resolveGatewayBase();
const KILO_PROFILE_ENDPOINT = `${KILO_API_BASE}/api/profile`;
export const KILO_ORG_HEADER = "X-KiloCode-OrganizationId";
const MODELS_FETCH_TIMEOUT_MS = 10_000;
const PROFILE_FETCH_TIMEOUT_MS = 10_000;
const USAGE_FETCH_TIMEOUT_MS = 10_000;

/** Which credential the tokens came from; an API key may read organization-scoped profile data. */
export type KiloCredentialKind = "uts" | "api-key";

export interface KiloAccess {
	/** Bearer for the Kilo API: profile, usage and balance. */
	apiToken: string;
	/** Bearer for the AI gateway: inference and the model catalog. */
	gatewayToken: string;
	organizationId?: string;
	kind: KiloCredentialKind;
}

export function withOrganizationHeader(
	headers: Record<string, string>,
	organizationId?: string,
): Record<string, string> {
	if (!organizationId) return headers;
	return { ...headers, [KILO_ORG_HEADER]: organizationId };
}

export interface KiloModelCatalogRequest {
	token?: string;
	organizationId?: string;
	signal?: AbortSignal;
}

export async function fetchKiloModelCatalog(request: KiloModelCatalogRequest = {}): Promise<OpenRouterModel[]> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"User-Agent": "pi-kilo-provider",
	};
	if (request.token) {
		headers.Authorization = `Bearer ${request.token}`;
	}
	const { organizationId } = request;
	// The gateway's personal catalog reads the selected organization from the header and answers
	// with that organization's catalog after a membership check, so one endpoint serves both.
	const modelsUrl = `${KILO_GATEWAY_BASE}/models`;

	const timeout = AbortSignal.timeout(MODELS_FETCH_TIMEOUT_MS);
	const response = await fetch(modelsUrl, {
		headers: withOrganizationHeader(headers, organizationId),
		signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
	});

	if (!response.ok) {
		throw new Error(`Failed to fetch models: ${response.status} ${response.statusText}`);
	}

	const json = (await response.json()) as { data?: OpenRouterModel[] };
	if (!json.data || !Array.isArray(json.data)) {
		throw new Error("Invalid models response: missing data array");
	}

	return json.data;
}

const KiloProfile = Type.Object(
	{
		organizations: Type.Optional(
			Type.Array(
				Type.Object(
					{
						id: Type.String({ minLength: 1 }),
						name: Type.String({ minLength: 1 }),
						role: Type.Optional(Type.String()),
					},
					{ additionalProperties: true },
				),
			),
		),
	},
	{ additionalProperties: true },
);
export type KiloProfile = Type.Static<typeof KiloProfile>;

export async function fetchKiloProfile(token: string, signal?: AbortSignal): Promise<KiloProfile> {
	const timeout = AbortSignal.timeout(PROFILE_FETCH_TIMEOUT_MS);
	const response = await fetch(KILO_PROFILE_ENDPOINT, {
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});

	if (!response.ok) {
		throw new Error(`Failed to fetch Kilo profile: ${response.status}`);
	}

	const profile: unknown = await response.json();
	if (!Value.Check(KiloProfile, profile)) throw new Error("Invalid Kilo profile response");
	return profile;
}

interface KiloBalance {
	balance?: number;
}

export type KiloUsageFetchPeriod = "week" | "month" | "year" | "all";

const BaseUsageRow = Type.Object({ date: Type.String(), total_cost: Type.Number() });
const GroupedUsageRow = Type.Object({
	date: Type.String(),
	total_cost: Type.Number(),
	model: Type.Optional(Type.Unknown()),
	total_input_tokens: Type.Optional(Type.Unknown()),
	total_output_tokens: Type.Optional(Type.Unknown()),
	total_cache_write_tokens: Type.Optional(Type.Unknown()),
	total_cache_hit_tokens: Type.Optional(Type.Unknown()),
});
const UsageString = Type.String();
const UsageNumber = Type.Number();
type BaseUsageRow = Type.Static<typeof BaseUsageRow>;
type GroupedUsageRow = Type.Static<typeof GroupedUsageRow>;

export interface KiloUsageEntry {
	date: string;
	totalCostMicrodollars: number;
	model?: string;
	totalInputTokens?: number;
	totalOutputTokens?: number;
	totalCacheWriteTokens?: number;
	totalCacheHitTokens?: number;
}

export interface KiloUsageRequestOptions {
	groupByModel?: boolean;
	signal?: AbortSignal;
}

function isIsoDate(value: unknown): value is string {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const date = new Date(`${value}T00:00:00.000Z`);
	return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

export type KiloUsageResult =
	| { status: "ok"; entries: KiloUsageEntry[] }
	/** A 5xx, rate limit, timeout or network failure: retrying can succeed. */
	| { status: "retryable" }
	/** A refusal or an unusable payload: retrying alone will not help. */
	| { status: "failed" };

function usageFailure(error: unknown): KiloUsageResult {
	if (
		error instanceof Error &&
		(error.name === "AbortError" || error.name === "TimeoutError" || error instanceof TypeError)
	) {
		return { status: "retryable" };
	}
	return { status: "failed" };
}

export async function fetchKiloUsageEntriesResult(
	access: KiloAccess,
	period: KiloUsageFetchPeriod,
	options: KiloUsageRequestOptions = {},
): Promise<KiloUsageResult> {
	// An API key keeps its organization view. Both Pi sign-in flows request an unbound grant,
	// so UTS usage reads stay personal even when the gateway uses an organization.
	const organizationView = access.kind === "api-key" ? access.organizationId : undefined;
	const query = new URLSearchParams({ period, viewType: organizationView ?? "personal" });
	if (options.groupByModel) query.set("groupByModel", "true");
	const timeout = AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
	let response: Response;
	try {
		response = await fetch(`${KILO_PROFILE_ENDPOINT}/usage?${query}`, {
			headers: withOrganizationHeader({ Authorization: `Bearer ${access.apiToken}` }, organizationView),
			signal,
		});
	} catch (error) {
		return options.signal?.aborted ? { status: "retryable" } : usageFailure(error);
	}
	if (!response.ok) {
		return response.status === 429 || response.status >= 500 ? { status: "retryable" } : { status: "failed" };
	}
	let payload: unknown;
	try {
		payload = await response.json();
	} catch (error) {
		return usageFailure(error);
	}
	if (typeof payload !== "object" || payload === null || !("usage" in payload)) return { status: "failed" };
	const rows: unknown[] = Array.isArray(payload.usage) ? payload.usage : [];
	if (!Array.isArray(payload.usage)) return { status: "failed" };

	const entries = rows.flatMap((entry) => {
		if (!Value.Check(BaseUsageRow, entry)) return [];
		const base: BaseUsageRow = Value.Decode(BaseUsageRow, entry);
		if (!isIsoDate(base.date) || !Number.isFinite(base.total_cost)) return [];
		if (!options.groupByModel) return [{ date: base.date, totalCostMicrodollars: base.total_cost }];
		const row: GroupedUsageRow = Value.Decode(GroupedUsageRow, entry);
		return [
			{
				date: base.date,
				totalCostMicrodollars: base.total_cost,
				model: Value.Check(UsageString, row.model) ? row.model : "Unknown model",
				totalInputTokens: Value.Check(UsageNumber, row.total_input_tokens) ? row.total_input_tokens : 0,
				totalOutputTokens: Value.Check(UsageNumber, row.total_output_tokens) ? row.total_output_tokens : 0,
				totalCacheWriteTokens: Value.Check(UsageNumber, row.total_cache_write_tokens)
					? row.total_cache_write_tokens
					: 0,
				totalCacheHitTokens: Value.Check(UsageNumber, row.total_cache_hit_tokens) ? row.total_cache_hit_tokens : 0,
			},
		];
	});
	return { status: "ok", entries };
}

export async function fetchKiloUsageEntries(
	access: KiloAccess,
	period: KiloUsageFetchPeriod,
	options: KiloUsageRequestOptions = {},
): Promise<KiloUsageEntry[] | null> {
	const result = await fetchKiloUsageEntriesResult(access, period, options);
	return result.status === "ok" ? result.entries : null;
}

export async function fetchKiloBalance(
	access: Pick<KiloAccess, "apiToken" | "organizationId" | "kind">,
): Promise<number | null> {
	try {
		const organizationView = access.kind === "api-key" ? access.organizationId : undefined;
		const response = await fetch(`${KILO_PROFILE_ENDPOINT}/balance`, {
			headers: withOrganizationHeader(
				{
					Authorization: `Bearer ${access.apiToken}`,
					"Content-Type": "application/json",
				},
				organizationView,
			),
		});

		if (!response.ok) {
			return null;
		}

		const data = (await response.json()) as KiloBalance;
		return data.balance ?? null;
	} catch {
		return null;
	}
}
