import { afterEach, describe, expect, test, vi } from "vitest";
import {
	fetchKiloBalance,
	fetchKiloModelCatalog,
	fetchKiloProfile,
	fetchKiloUsageEntries,
	fetchKiloUsageEntriesResult,
	KILO_API_BASE,
	KILO_GATEWAY_BASE,
	KILO_ORG_HEADER,
	resolveGatewayBase,
	withOrganizationHeader,
} from "../src/api.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("withOrganizationHeader", () => {
	test("returns the original object when there is no organization", () => {
		const headers = { Authorization: "Bearer token" };

		expect(withOrganizationHeader(headers)).toBe(headers);
	});

	test("adds the organization header with the exact spelling and value", () => {
		expect(withOrganizationHeader({}, "organization-id")).toEqual({
			[KILO_ORG_HEADER]: "organization-id",
		});
		expect(KILO_ORG_HEADER).toBe("X-KiloCode-OrganizationId");
	});

	test("preserves existing headers", () => {
		expect(
			withOrganizationHeader(
				{ Authorization: "Bearer token", "Content-Type": "application/json" },
				"organization-id",
			),
		).toEqual({
			Authorization: "Bearer token",
			"Content-Type": "application/json",
			"X-KiloCode-OrganizationId": "organization-id",
		});
	});

	test("does not mutate the input when adding an organization", () => {
		const headers = { Authorization: "Bearer token" };

		withOrganizationHeader(headers, "organization-id");

		expect(headers).toEqual({ Authorization: "Bearer token" });
	});
});

describe("resolveGatewayBase", () => {
	test("prefers an explicit gateway URL", () => {
		expect(
			resolveGatewayBase({
				KILO_GATEWAY_URL: "https://gateway.example/api/v1/",
				KILO_API_URL: "https://app.example",
			}),
		).toBe("https://gateway.example/api/v1");
	});

	test("derives the web rewrite path from KILO_API_URL", () => {
		expect(resolveGatewayBase({ KILO_API_URL: "http://localhost:3000/" })).toBe("http://localhost:3000/api/gateway");
	});

	test("defaults to the production gateway", () => {
		expect(resolveGatewayBase({})).toBe("https://ai-gateway.kilo.ai/api/v1");
	});
});

describe("fetchKiloModelCatalog", () => {
	const catalog = [{ id: "acme/model", name: "Acme Model", context_length: 128_000 }];
	const catalogResponse = () => new Response(JSON.stringify({ data: catalog }), { status: 200 });

	test("fetches the anonymous gateway catalog with a timeout", async () => {
		const timeout = vi.spyOn(AbortSignal, "timeout");
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(catalogResponse());
		vi.stubGlobal("fetch", fetchMock);

		await expect(fetchKiloModelCatalog()).resolves.toEqual(catalog);

		expect(timeout).toHaveBeenCalledWith(10_000);
		expect(fetchMock).toHaveBeenCalledWith(`${KILO_GATEWAY_BASE}/models`, {
			headers: { "Content-Type": "application/json", "User-Agent": "pi-kilo-provider" },
			signal: timeout.mock.results[0]?.value,
		});
	});

	test("authenticates personal gateway catalog requests", async () => {
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(catalogResponse());
		vi.stubGlobal("fetch", fetchMock);

		await fetchKiloModelCatalog({ token: "access-token" });

		expect(fetchMock).toHaveBeenCalledWith(
			`${KILO_GATEWAY_BASE}/models`,
			expect.objectContaining({
				headers: {
					Authorization: "Bearer access-token",
					"Content-Type": "application/json",
					"User-Agent": "pi-kilo-provider",
				},
			}),
		);
	});

	test("fetches an encoded organization catalog with organization headers", async () => {
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(catalogResponse());
		vi.stubGlobal("fetch", fetchMock);

		await fetchKiloModelCatalog({ token: "access-token", organizationId: "team/one" });

		expect(fetchMock).toHaveBeenCalledWith(
			`${KILO_GATEWAY_BASE}/models`,
			expect.objectContaining({
				headers: {
					Authorization: "Bearer access-token",
					"Content-Type": "application/json",
					"User-Agent": "pi-kilo-provider",
					"X-KiloCode-OrganizationId": "team/one",
				},
			}),
		);
	});

	test("rejects a non-OK catalog response", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn<typeof fetch>()
				.mockResolvedValue(new Response(null, { status: 503, statusText: "Service Unavailable" })),
		);

		await expect(fetchKiloModelCatalog()).rejects.toThrow("Failed to fetch models: 503 Service Unavailable");
	});

	test.each([
		["missing", {}],
		["not an array", { data: {} }],
	])("rejects a catalog response whose data array is %s", async (_name, body) => {
		vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body))));

		await expect(fetchKiloModelCatalog()).rejects.toThrow("Invalid models response: missing data array");
	});
});

describe("fetchKiloProfile", () => {
	test("fetches the default profile URL with bearer and content-type headers", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response(JSON.stringify({ email: "user@example.com" }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		await fetchKiloProfile("access-token");

		expect(fetchMock).toHaveBeenCalledWith(`${KILO_API_BASE}/api/profile`, {
			headers: {
				Authorization: "Bearer access-token",
				"Content-Type": "application/json",
			},
			signal: expect.any(AbortSignal),
		});
	});

	test("returns the parsed profile on success", async () => {
		const profile = {
			user: { email: "user@example.com", name: "User" },
			organizations: [{ id: "org-id", name: "Organization", role: "member" }],
		};
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(profile), { status: 200 })),
		);

		await expect(fetchKiloProfile("access-token")).resolves.toEqual(profile);
	});

	test.each([
		{ organizations: {} },
		{ organizations: [{ id: "", name: "Team" }] },
		{ organizations: [{ id: "team", role: 42, name: "Team" }] },
	])("rejects malformed organization choices: %j", async (profile) => {
		vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json(profile)));

		await expect(fetchKiloProfile("access-token")).rejects.toThrow("Invalid Kilo profile response");
	});

	test("throws the exact error for a non-OK response", async () => {
		vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 })));

		await expect(fetchKiloProfile("access-token")).rejects.toThrow("Failed to fetch Kilo profile: 503");
	});

	test("propagates a fetch rejection unchanged", async () => {
		const error = new Error("network failure");
		vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue(error));

		await expect(fetchKiloProfile("access-token")).rejects.toBe(error);
	});
});

describe("fetchKiloUsageEntries", () => {
	test("requests weekly personal usage and normalizes valid rows", async () => {
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
			new Response(
				JSON.stringify({
					usage: [
						{
							date: "2026-08-22",
							model: "kilo/code",
							total_cost: 1_250_000,
							request_count: 3,
							total_input_tokens: 100,
							total_output_tokens: 200,
							total_cache_write_tokens: 30,
							total_cache_hit_tokens: 40,
						},
						{ date: "invalid", total_cost: 10 },
						{ date: "2026-08-21", total_cost: "bad" },
					],
				}),
				{ status: 200 },
			),
		);
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			fetchKiloUsageEntries({ apiToken: "access-token", gatewayToken: "access-token", kind: "uts" }, "week", {
				groupByModel: true,
			}),
		).resolves.toEqual([
			{
				date: "2026-08-22",
				model: "kilo/code",
				totalCostMicrodollars: 1_250_000,
				totalInputTokens: 100,
				totalOutputTokens: 200,
				totalCacheWriteTokens: 30,
				totalCacheHitTokens: 40,
			},
		]);
		expect(fetchMock).toHaveBeenCalledWith(
			`${KILO_API_BASE}/api/profile/usage?period=week&viewType=personal&groupByModel=true`,
			expect.objectContaining({ headers: { Authorization: "Bearer access-token" } }),
		);
	});

	test("keeps a selected organization out of the personal usage read", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response(JSON.stringify({ usage: [] }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		await fetchKiloUsageEntries(
			{
				apiToken: "access-token",
				gatewayToken: "access-token",
				organizationId: "organization-id",
				kind: "uts",
			},
			"month",
		);

		expect(fetchMock).toHaveBeenCalledWith(
			`${KILO_API_BASE}/api/profile/usage?period=month&viewType=personal`,
			expect.objectContaining({ headers: { Authorization: "Bearer access-token" } }),
		);
		expect(fetchMock.mock.calls[0]?.[1]?.headers).not.toHaveProperty(KILO_ORG_HEADER);
	});

	test("keeps the organization view for an API key session", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response(JSON.stringify({ usage: [] }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		await fetchKiloUsageEntries(
			{
				apiToken: "api-key",
				gatewayToken: "api-key",
				organizationId: "organization-id",
				kind: "api-key",
			},
			"month",
		);

		expect(fetchMock).toHaveBeenCalledWith(
			`${KILO_API_BASE}/api/profile/usage?period=month&viewType=organization-id`,
			expect.objectContaining({
				headers: {
					Authorization: "Bearer api-key",
					"X-KiloCode-OrganizationId": "organization-id",
				},
			}),
		);
	});

	test.each([
		["a non-OK response", () => Promise.resolve(new Response(null, { status: 503 }))],
		["a malformed payload", () => Promise.resolve(new Response(JSON.stringify({}), { status: 200 }))],
		["a network error", () => Promise.reject(new Error("network failure"))],
	])("returns null for %s", async (_name, response) => {
		vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(response));

		await expect(
			fetchKiloUsageEntries({ apiToken: "access-token", gatewayToken: "access-token", kind: "uts" }, "week"),
		).resolves.toBeNull();
	});
});

describe("fetchKiloUsageEntriesResult", () => {
	test("reports a 503 as retryable", async () => {
		vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 })));

		await expect(
			fetchKiloUsageEntriesResult({ apiToken: "access-token", gatewayToken: "access-token", kind: "uts" }, "week"),
		).resolves.toEqual({ status: "retryable" });
	});

	test("reports a 429 as retryable", async () => {
		vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 429 })));

		await expect(
			fetchKiloUsageEntriesResult({ apiToken: "access-token", gatewayToken: "access-token", kind: "uts" }, "week"),
		).resolves.toEqual({ status: "retryable" });
	});

	test("reports a 401 as failed", async () => {
		vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 })));

		await expect(
			fetchKiloUsageEntriesResult({ apiToken: "access-token", gatewayToken: "access-token", kind: "uts" }, "week"),
		).resolves.toEqual({ status: "failed" });
	});

	test("reports a malformed payload as failed", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 })),
		);

		await expect(
			fetchKiloUsageEntriesResult({ apiToken: "access-token", gatewayToken: "access-token", kind: "uts" }, "week"),
		).resolves.toEqual({ status: "failed" });
	});

	test("reports a timed-out body as retryable", async () => {
		const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
		const response = {
			ok: true,
			status: 200,
			json: async () => {
				throw timeout;
			},
		} as unknown as Response;
		vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(response));

		await expect(
			fetchKiloUsageEntriesResult({ apiToken: "access-token", gatewayToken: "access-token", kind: "uts" }, "week"),
		).resolves.toEqual({ status: "retryable" });
	});

	test("reports a null payload as failed", async () => {
		vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response("null", { status: 200 })));

		await expect(
			fetchKiloUsageEntriesResult({ apiToken: "access-token", gatewayToken: "access-token", kind: "uts" }, "week"),
		).resolves.toEqual({ status: "failed" });
	});

	test("returns entries on success", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn<typeof fetch>()
				.mockResolvedValue(
					new Response(JSON.stringify({ usage: [{ date: "2026-08-22", total_cost: 1 }] }), { status: 200 }),
				),
		);

		await expect(
			fetchKiloUsageEntriesResult({ apiToken: "access-token", gatewayToken: "access-token", kind: "uts" }, "week"),
		).resolves.toEqual({
			status: "ok",
			entries: [{ date: "2026-08-22", totalCostMicrodollars: 1 }],
		});
	});
});

describe("fetchKiloBalance", () => {
	test("fetches the balance URL with bearer and content-type headers", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response(JSON.stringify({ balance: 12.34 }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		await fetchKiloBalance({ apiToken: "access-token", kind: "uts" });

		expect(fetchMock).toHaveBeenCalledWith(`${KILO_API_BASE}/api/profile/balance`, {
			headers: {
				Authorization: "Bearer access-token",
				"Content-Type": "application/json",
			},
		});
	});

	test("never sends an organization header", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response(JSON.stringify({ balance: 12.34 }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		await fetchKiloBalance({ apiToken: "access-token", kind: "uts" });

		expect(fetchMock.mock.calls[0]?.[1]).toEqual({
			headers: {
				Authorization: "Bearer access-token",
				"Content-Type": "application/json",
			},
		});
	});

	test("sends the organization header for an API key session", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response(JSON.stringify({ balance: 12.34 }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		await fetchKiloBalance({
			apiToken: "api-key",
			organizationId: "organization-id",
			kind: "api-key",
		});

		expect(fetchMock.mock.calls[0]?.[1]).toEqual({
			headers: {
				Authorization: "Bearer api-key",
				"Content-Type": "application/json",
				"X-KiloCode-OrganizationId": "organization-id",
			},
		});
	});

	test("preserves a zero balance on success", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ balance: 0 }), { status: 200 })),
		);

		await expect(fetchKiloBalance({ apiToken: "access-token", kind: "uts" })).resolves.toBe(0);
	});

	test("returns the balance on success", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ balance: 12.34 }), { status: 200 })),
		);

		await expect(fetchKiloBalance({ apiToken: "access-token", kind: "uts" })).resolves.toBe(12.34);
	});

	test("returns null when the successful response has no balance", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 })),
		);

		await expect(fetchKiloBalance({ apiToken: "access-token", kind: "uts" })).resolves.toBeNull();
	});

	test("returns null for a non-OK response", async () => {
		vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 })));

		await expect(fetchKiloBalance({ apiToken: "access-token", kind: "uts" })).resolves.toBeNull();
	});

	test("returns null when fetch rejects", async () => {
		vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue(new Error("network failure")));

		await expect(fetchKiloBalance({ apiToken: "access-token", kind: "uts" })).resolves.toBeNull();
	});
});
