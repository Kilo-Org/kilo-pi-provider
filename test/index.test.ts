import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import kiloExtension, { type KiloExtensionApi, parsePrice } from "../src/index.ts";

const temporaryDirectories: string[] = [];
let agentDirectory: string;

beforeEach(() => {
	agentDirectory = mkdtempSync(join(tmpdir(), "kilo-pi-provider-test-"));
	temporaryDirectories.push(agentDirectory);
	writeFileSync(join(agentDirectory, "auth.json"), "{}");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDirectory);
	vi.stubEnv("KILO_API_KEY", "");
	vi.stubEnv("KILO_ORG_ID", "");
	vi.stubEnv("KILOCODE_ORGANIZATION_ID", "");
	vi.stubEnv("KILO_PI_CUSTOM_FOOTER", "0");
	vi.stubEnv("KILO_PI_SHOW_CREDITS", "");
	vi.stubEnv("KILO_PI_USAGE", "");
	vi.stubEnv("KILO_PI_SHOW_FOR_OTHER_PROVIDERS", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();

	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function setAuth(auth: object): void {
	writeFileSync(join(agentDirectory, "auth.json"), JSON.stringify(auth));
}

const refreshToken = `kilo_rt_${"A".repeat(65)}`;

function storedKiloAuth(overrides: Record<string, unknown> = {}) {
	return {
		kilo: {
			type: "oauth",
			refresh: refreshToken,
			access: "stored-gateway-token",
			apiAccess: "stored-api-token",
			dpopKey: "device-key",
			expires: Date.now() + 10 * 60_000,
			...overrides,
		},
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const catalogResponse = () =>
	new Response(
		JSON.stringify({
			data: [
				{
					id: "acme/code-model:free",
					name: "Acme Code Model",
					context_length: 128_000,
					max_completion_tokens: 16_000,
					pricing: { prompt: "0", completion: "0" },
					architecture: {
						input_modalities: ["text"],
						output_modalities: ["text"],
					},
					supported_parameters: ["reasoning"],
				},
			],
		}),
		{ status: 200, headers: { "Content-Type": "application/json" } },
	);

test("parsePrice returns zero for an invalid price", () => {
	expect(parsePrice("not-a-number")).toBe(0);
});

async function customFooterWasInstalled(customFooter: string): Promise<boolean> {
	vi.stubEnv("KILO_PI_CUSTOM_FOOTER", customFooter);
	vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(catalogResponse()));

	const on = vi.fn();
	const setFooter = vi.fn();
	await kiloExtension(extensionApi(vi.fn(), on));

	const context = { model: { provider: "kilo" }, hasUI: true, ui: { setFooter, setStatus: vi.fn() } };
	await Promise.all(handlers(on, "session_start").map((run) => run({}, context)));

	return setFooter.mock.calls.length > 0;
}

test("does not install the custom footer when disabled", async () => {
	await expect(customFooterWasInstalled("0")).resolves.toBe(false);
});

test("installs the custom footer by default", async () => {
	await expect(customFooterWasInstalled("")).resolves.toBe(true);
});

test("hides ambient Kilo UI at startup for another provider", async () => {
	const runtime = createRuntime({ apiKey: "api-key", provider: "other" });
	vi.stubEnv("KILO_PI_CUSTOM_FOOTER", "1");
	vi.stubEnv("KILO_PI_USAGE", "day");

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	await Promise.all(handlers(runtime.on, "session_start").map((run) => run({}, runtime.context)));

	expect(runtime.context.ui.setFooter).not.toHaveBeenCalled();
	for (const key of ["kilo-credits", "kilo-usage-day", "kilo-usage-week", "kilo-usage-month", "kilo-usage-year"]) {
		expect(runtime.setStatus).toHaveBeenCalledWith(key, undefined);
	}
	expect(runtime.fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/models"))).toHaveLength(2);
	expect(runtime.fetchMock.mock.calls.some(([url]) => String(url).endsWith("/balance"))).toBe(false);
	expect(runtime.fetchMock.mock.calls.some(([url]) => String(url).includes("/usage?"))).toBe(false);
});

test("model selection hides and restores ambient Kilo UI", async () => {
	const runtime = createRuntime({ apiKey: "api-key" });
	vi.stubEnv("KILO_PI_CUSTOM_FOOTER", "1");

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	await Promise.all(handlers(runtime.on, "session_start").map((run) => run({}, runtime.context)));
	expect(runtime.context.ui.setFooter).toHaveBeenLastCalledWith(expect.any(Function));

	runtime.context.model.provider = "other";
	await handler(runtime.on, "model_select")({ model: { provider: "other" } }, runtime.context);
	expect(runtime.context.ui.setFooter).toHaveBeenLastCalledWith(undefined);
	expect(runtime.setStatus).toHaveBeenCalledWith("kilo-credits", undefined);

	runtime.context.model.provider = "kilo";
	await handler(runtime.on, "model_select")({ model: { provider: "kilo" } }, runtime.context);
	expect(runtime.context.ui.setFooter).toHaveBeenLastCalledWith(expect.any(Function));
	expect(runtime.setStatus).toHaveBeenLastCalledWith("kilo-credits", "💰 $12.34");
});

test("selecting a Kilo model immediately restores configured usage status", async () => {
	vi.stubEnv("KILO_PI_USAGE", "day");
	const runtime = createRuntime({
		apiKey: "api-key",
		provider: "other",
		usage: { usage: [{ date: new Date().toISOString().slice(0, 10), total_cost: 4_000_000 }] },
	});

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	runtime.context.model.provider = "kilo";
	await handler(runtime.on, "model_select")({ model: { provider: "kilo" } }, runtime.context);

	await vi.waitFor(() => {
		expect(runtime.setStatus).toHaveBeenCalledWith("kilo-usage-day", "💸 $4.00 today");
	});
});

test("exposes Kilo credits when the custom footer is disabled", async () => {
	setAuth(storedKiloAuth());

	const fetchMock = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(catalogResponse())
		.mockResolvedValueOnce(catalogResponse())
		.mockResolvedValueOnce(
			new Response(JSON.stringify({ balance: 12.34 }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);
	vi.stubGlobal("fetch", fetchMock);

	const on = vi.fn();
	const setStatus = vi.fn();
	await kiloExtension(extensionApi(vi.fn(), on));

	const context = {
		model: { provider: "kilo" },
		hasUI: true,
		ui: { setFooter: vi.fn(), setStatus, theme: { fg: vi.fn((_tone, text) => text) } },
		modelRegistry: { registerProvider: vi.fn() },
	};
	await Promise.all(handlers(on, "session_start").map((run) => run({}, context)));

	expect(setStatus).toHaveBeenCalledWith("kilo-credits", "💰 $12.34");
	expect(context.ui.setFooter).not.toHaveBeenCalled();
	const balanceCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/balance"));
	expect(balanceCall?.[1]).toMatchObject({
		headers: expect.objectContaining({ Authorization: "Bearer stored-api-token" }),
	});
});

test("labels UTS organization credits as personal and omits the organization header", async () => {
	setAuth(storedKiloAuth({ accountId: "organization-id" }));
	const fetchMock = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(catalogResponse())
		.mockResolvedValueOnce(catalogResponse())
		.mockResolvedValueOnce(new Response(JSON.stringify({ balance: 12.34 }), { status: 200 }));
	vi.stubGlobal("fetch", fetchMock);
	const on = vi.fn();
	const setStatus = vi.fn();
	await kiloExtension(extensionApi(vi.fn(), on));
	const context = {
		model: { provider: "kilo" },
		hasUI: true,
		ui: { setFooter: vi.fn(), setStatus, theme: { fg: vi.fn((_tone, text) => text) } },
		modelRegistry: { registerProvider: vi.fn() },
	};
	await Promise.all(handlers(on, "session_start").map((run) => run({}, context)));

	expect(setStatus).toHaveBeenCalledWith("kilo-credits", "💰 $12.34 personal");
	const balanceCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/balance"));
	expect(balanceCall?.[1]?.headers).not.toHaveProperty("X-KiloCode-OrganizationId");
});

test("does not fetch or display credits when KILO_PI_SHOW_CREDITS is disabled", async () => {
	const runtime = createRuntime({ apiKey: "api-key" });
	const configDirectory = join(agentDirectory, "extensions", "kilo-pi-provider");
	mkdirSync(configDirectory, { recursive: true });
	writeFileSync(join(configDirectory, "config.json"), JSON.stringify({ credits: { enabled: false } }));

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	await handler(runtime.on, "session_start")({}, runtime.context);
	await handler(runtime.on, "model_select")({ model: { provider: "kilo" } }, runtime.context);
	await handler(runtime.on, "turn_end")({}, runtime.context);

	expect(runtime.fetchMock.mock.calls.some(([url]) => String(url).endsWith("/balance"))).toBe(false);
	expect(runtime.setStatus).not.toHaveBeenCalledWith("kilo-credits", expect.anything());
});

test("registers anonymous free models from the Kilo catalog", async () => {
	const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(catalogResponse());
	vi.stubGlobal("fetch", fetchMock);

	const registerProvider = vi.fn();
	const on = vi.fn();

	await kiloExtension(extensionApi(registerProvider, on));

	expect(fetchMock).toHaveBeenCalledOnce();
	expect(fetchMock.mock.calls[0]?.[0]).toBe("https://ai-gateway.kilo.ai/api/v1/models");
	expect(registerProvider).toHaveBeenCalledWith(
		"kilo",
		expect.objectContaining({
			baseUrl: "https://ai-gateway.kilo.ai/api/v1",
			apiKey: "$KILO_API_KEY",
			api: "openai-responses",
			streamSimple: expect.any(Function),
			models: [
				expect.objectContaining({
					id: "acme/code-model:free",
					name: "Acme Code Model",
					api: "openai-completions",
					reasoning: true,
					input: ["text"],
					contextWindow: 128_000,
					maxTokens: 16_000,
				}),
			],
		}),
	);
});

test("adds the Kilo session header to chat-completions requests", async () => {
	const runtime = createRuntime({ apiKey: "api-key" });

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	const headers: Record<string, string | null> = {};
	await handler(runtime.on, "before_provider_headers")(
		{ type: "before_provider_headers", headers },
		{
			...runtime.context,
			model: { provider: "kilo", api: "openai-completions" },
			sessionManager: { getSessionId: () => "session-123" },
		},
	);

	expect(headers).toEqual({ "x-kilo-session": "session-123" });
});

test.each([
	["another provider", { provider: "other", api: "openai-completions" }],
	["a Responses model", { provider: "kilo", api: "openai-responses" }],
])("does not add the Kilo session header for %s", async (_name, model) => {
	const runtime = createRuntime();

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	const headers: Record<string, string | null> = { "X-Keep": "1" };
	await handler(runtime.on, "before_provider_headers")(
		{ type: "before_provider_headers", headers },
		{ ...runtime.context, model, sessionManager: { getSessionId: () => "session-123" } },
	);

	expect(headers).toEqual({ "X-Keep": "1" });
});

test("loads the organization catalog with the stored gateway token", async () => {
	setAuth(storedKiloAuth({ accountId: "organization-id" }));

	const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(catalogResponse());
	vi.stubGlobal("fetch", fetchMock);

	await kiloExtension(extensionApi(vi.fn(), vi.fn()));

	expect(fetchMock).toHaveBeenCalledOnce();
	expect(fetchMock).toHaveBeenCalledWith(
		"https://ai-gateway.kilo.ai/api/v1/models",
		expect.objectContaining({
			headers: expect.objectContaining({
				Authorization: "Bearer stored-gateway-token",
				"X-KiloCode-OrganizationId": "organization-id",
			}),
		}),
	);
});

test("loads the organization catalog with KILO_API_KEY", async () => {
	vi.stubEnv("KILO_API_KEY", "environment-api-key");
	vi.stubEnv("KILO_ORG_ID", "organization-id");
	vi.stubEnv("KILOCODE_ORGANIZATION_ID", "");

	const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(catalogResponse());
	vi.stubGlobal("fetch", fetchMock);

	await kiloExtension(extensionApi(vi.fn(), vi.fn()));

	expect(fetchMock).toHaveBeenCalledOnce();
	expect(fetchMock).toHaveBeenCalledWith(
		"https://ai-gateway.kilo.ai/api/v1/models",
		expect.objectContaining({
			headers: expect.objectContaining({
				Authorization: "Bearer environment-api-key",
				"X-KiloCode-OrganizationId": "organization-id",
			}),
		}),
	);
});

test("OAuth model refresh replaces Kilo models with the cached organization catalog", async () => {
	setAuth(storedKiloAuth({ accountId: "organization-id" }));
	vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(catalogResponse()));
	const registerProvider = vi.fn();

	await kiloExtension(extensionApi(registerProvider, vi.fn()));
	const oauth = registerProvider.mock.calls[0]?.[1]?.oauth;
	const otherModel = { ...registeredModel, id: "other/model", provider: "other" };
	const credentials = {
		access: "access-token",
		refresh: refreshToken,
		apiAccess: "api-token",
		dpopKey: "device-key",
		expires: 0,
		accountId: "organization-id",
	};

	expect(oauth.getApiKey(credentials)).toBe("access-token");
	expect(oauth.modifyModels([registeredModel, otherModel], credentials)).toEqual([
		otherModel,
		expect.objectContaining({
			id: "acme/code-model:free",
			name: "Acme Code Model",
			provider: "kilo",
			api: "openai-completions",
			baseUrl: registeredModel.baseUrl,
			headers: { "X-KiloCode-OrganizationId": "organization-id" },
		}),
	]);
});

const registeredModel = {
	id: "kilo/template",
	name: "Kilo Template",
	api: "openai-responses",
	provider: "kilo",
	baseUrl: "https://ai-gateway.kilo.ai/api/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000,
	maxTokens: 100,
};

type ExtensionHandler = (event: unknown, context: unknown) => Promise<unknown>;

type ExtensionOn = ReturnType<typeof vi.fn>;
type RegisterProvider = ReturnType<typeof vi.fn>;

function extensionApi(registerProvider: RegisterProvider, on: ExtensionOn): KiloExtensionApi {
	// SAFETY: these spies implement the extension methods used during initialization; calls are verified by the tests.
	return { registerProvider, on, getThinkingLevel: vi.fn(), registerCommand: vi.fn() } as KiloExtensionApi;
}

function extensionHandler(run: ReturnType<typeof vi.fn>): ExtensionHandler {
	// SAFETY: every recorded second argument comes from pi.on and is therefore an extension event handler.
	return run as ExtensionHandler;
}

function handlers(on: ExtensionOn, event: string): ExtensionHandler[] {
	return on.mock.calls.filter(([name]) => name === event).map(([, run]) => extensionHandler(run));
}

function handler(on: ExtensionOn, event: string): ExtensionHandler {
	const registered = on.mock.calls.find(([name]) => name === event)?.[1];
	if (!registered) throw new Error(`${event} handler not registered`);
	return extensionHandler(registered);
}

function createRuntime(
	options: {
		auth?: object;
		apiKey?: string;
		organizationId?: string;
		balance?: number;
		balanceResponse?: Promise<Response>;
		sessionCatalogResponse?: Promise<Response>;
		usage?: unknown;
		usageResponse?: Promise<Response>;
		provider?: string;
	} = {},
) {
	if (options.auth) setAuth(options.auth);
	vi.stubEnv("KILO_API_KEY", options.apiKey ?? "");
	vi.stubEnv("KILO_ORG_ID", options.organizationId ?? "");
	let catalogRequestCount = 0;
	const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
		const url = String(input);
		if (url.endsWith("/balance")) {
			return (
				options.balanceResponse ??
				new Response(JSON.stringify({ balance: options.balance ?? 12.34 }), { status: 200 })
			);
		}
		if (url.includes("/usage?")) {
			return options.usageResponse ?? new Response(JSON.stringify(options.usage ?? { usage: [] }), { status: 200 });
		}
		catalogRequestCount += 1;
		if (catalogRequestCount === 2 && options.sessionCatalogResponse) return options.sessionCatalogResponse;
		return catalogResponse();
	});
	vi.stubGlobal("fetch", fetchMock);
	const on = vi.fn();
	const setStatus = vi.fn();
	const setWidget = vi.fn();
	const theme = {
		fg: vi.fn((_tone: string, text: string) => text),
		getFgAnsi: vi.fn(() => "dark-accent"),
	};
	const context = {
		model: { provider: options.provider ?? "kilo" },
		mode: "tui",
		hasUI: true,
		ui: { setFooter: vi.fn(), setStatus, setWidget, theme },
		modelRegistry: { registerProvider: vi.fn() },
	};

	return { context, fetchMock, on, setStatus, setWidget, theme };
}

test("session lifecycle installs and removes theme status synchronization", async () => {
	const runtime = createRuntime();

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	await handler(runtime.on, "session_start")({}, runtime.context);

	expect(runtime.setWidget).toHaveBeenCalledWith("kilo-theme-sync", expect.any(Function), {
		placement: "belowEditor",
	});

	await handler(runtime.on, "session_shutdown")({}, runtime.context);
	expect(runtime.setWidget).toHaveBeenLastCalledWith("kilo-theme-sync", undefined, {
		placement: "belowEditor",
	});
});

test("session_start does not request balance after switching away during catalog refresh", async () => {
	const sessionCatalogResponse = deferred<Response>();
	const runtime = createRuntime({ apiKey: "api-key", sessionCatalogResponse: sessionCatalogResponse.promise });

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	const sessionStart = handler(runtime.on, "session_start")({}, runtime.context);
	await vi.waitFor(() => expect(runtime.fetchMock).toHaveBeenCalledTimes(2));

	runtime.context.model.provider = "other";
	await handler(runtime.on, "model_select")({ model: { provider: "other" } }, runtime.context);
	sessionCatalogResponse.resolve(catalogResponse());
	await sessionStart;

	expect(runtime.fetchMock.mock.calls.some(([url]) => String(url).endsWith("/balance"))).toBe(false);
});

test("session_start refreshes the API-key catalog and credits", async () => {
	const runtime = createRuntime({ apiKey: "api-key", organizationId: "org-id" });

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	await handler(runtime.on, "session_start")({}, runtime.context);

	expect(runtime.fetchMock.mock.calls).toEqual([
		[
			"https://ai-gateway.kilo.ai/api/v1/models",
			expect.objectContaining({
				headers: expect.objectContaining({
					Authorization: "Bearer api-key",
					"X-KiloCode-OrganizationId": "org-id",
				}),
			}),
		],
		[
			"https://ai-gateway.kilo.ai/api/v1/models",
			expect.objectContaining({
				headers: expect.objectContaining({
					Authorization: "Bearer api-key",
					"X-KiloCode-OrganizationId": "org-id",
				}),
			}),
		],
		[
			"https://api.kilo.ai/api/profile/balance",
			expect.objectContaining({
				headers: {
					Authorization: "Bearer api-key",
					"Content-Type": "application/json",
					"X-KiloCode-OrganizationId": "org-id",
				},
			}),
		],
	]);
	expect(runtime.setStatus).toHaveBeenCalledWith("kilo-credits", "💰 $12.34");
});

test.each([
	["model_select", { model: { provider: "kilo" } }],
	["turn_end", {}],
])("%s refreshes API-key credits", async (event, payload) => {
	const runtime = createRuntime({ apiKey: "api-key", organizationId: "org-id" });

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	await handler(runtime.on, event)(payload, runtime.context);

	expect(runtime.fetchMock.mock.calls[1]).toEqual([
		"https://api.kilo.ai/api/profile/balance",
		expect.objectContaining({
			headers: {
				Authorization: "Bearer api-key",
				"Content-Type": "application/json",
				"X-KiloCode-OrganizationId": "org-id",
			},
		}),
	]);
	expect(runtime.setStatus).toHaveBeenCalledWith("kilo-credits", "💰 $12.34");
});

test.each([
	["session_start", {}, {}, {}, 1, "kilo-credits"],
	["session_start", {}, { apiKey: "api-key" }, { hasUI: false }, 2, undefined],
	["model_select", { model: { provider: "other" } }, { apiKey: "api-key" }, {}, 1, "kilo-credits"],
	["turn_end", {}, { apiKey: "api-key" }, { hasUI: false }, 1, undefined],
])(
	"%s skips credit work when access, UI, or Kilo model requirements are unmet",
	async (event, payload, runtimeOptions, contextOverrides, expectedFetchCount, expectedStatus) => {
		const runtime = createRuntime(runtimeOptions);
		const context = { ...runtime.context, ...contextOverrides };

		await kiloExtension(extensionApi(vi.fn(), runtime.on));
		await handler(runtime.on, event)(payload, context);

		expect(runtime.fetchMock).toHaveBeenCalledTimes(expectedFetchCount);
		if (expectedStatus) {
			expect(runtime.setStatus).toHaveBeenCalledWith(expectedStatus, undefined);
		} else {
			expect(runtime.setStatus).not.toHaveBeenCalled();
		}
	},
);

test.each([
	["API key", {}, "api-key", undefined],
	["OAuth", storedKiloAuth(), "", undefined],
	[
		"unauthenticated",
		{},
		"",
		{
			message: {
				customType: "kilo",
				content: "By using Kilo, you agree to the Terms of Service: https://kilo.ai/terms",
				display: true,
			},
		},
	],
])("before_agent_start handles %s Kilo access", async (_name, auth, apiKey, expected) => {
	const runtime = createRuntime({ auth, apiKey });

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	const beforeAgentStart = handler(runtime.on, "before_agent_start");
	await expect(beforeAgentStart({}, { model: { provider: "kilo" } })).resolves.toEqual(expected);
	await expect(beforeAgentStart({}, { model: { provider: "kilo" } })).resolves.toBeUndefined();
});

test("does not request usage or set a usage status by default", async () => {
	const runtime = createRuntime({ apiKey: "api-key" });

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	await handler(runtime.on, "session_start")({}, runtime.context);
	await handler(runtime.on, "turn_end")({}, runtime.context);

	expect(runtime.fetchMock.mock.calls.some(([url]) => String(url).includes("/usage?"))).toBe(false);
	expect(runtime.setStatus).not.toHaveBeenCalledWith("kilo-usage-day", expect.anything());
});

test.each(["1", "true", "yes", "day"])("%s enables daily usage status refreshes", async (value) => {
	vi.stubEnv("KILO_PI_USAGE", value);
	const runtime = createRuntime({
		apiKey: "api-key",
		usage: { usage: [{ date: new Date().toISOString().slice(0, 10), total_cost: 1_234_567 }] },
	});

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	await handler(runtime.on, "session_start")({}, runtime.context);

	await vi.waitFor(() => {
		expect(runtime.setStatus).toHaveBeenCalledWith("kilo-usage-day", "💸 $1.23 today");
	});
	expect(runtime.fetchMock.mock.calls.some(([url]) => String(url).includes("/usage?period=week"))).toBe(true);
});

test("turn_end skips ambient API calls for another provider", async () => {
	vi.stubEnv("KILO_PI_USAGE", "day");
	const runtime = createRuntime({ apiKey: "api-key", provider: "other" });

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	await handler(runtime.on, "turn_end")({}, runtime.context);

	expect(runtime.fetchMock).toHaveBeenCalledTimes(1);
	expect(runtime.setStatus).not.toHaveBeenCalled();
});

test("the display override keeps turn-related ambient API calls enabled", async () => {
	vi.stubEnv("KILO_PI_SHOW_FOR_OTHER_PROVIDERS", "1");
	vi.stubEnv("KILO_PI_USAGE", "day");
	const runtime = createRuntime({ apiKey: "api-key", provider: "other" });

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	await handler(runtime.on, "turn_end")({}, runtime.context);

	await vi.waitFor(() => expect(runtime.fetchMock).toHaveBeenCalledTimes(3));
});

test("turn_end schedules an enabled daily usage refresh", async () => {
	vi.stubEnv("KILO_PI_USAGE", "day");
	const runtime = createRuntime({
		apiKey: "api-key",
		usage: { usage: [{ date: new Date().toISOString().slice(0, 10), total_cost: 2_000_000 }] },
	});

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	await handler(runtime.on, "turn_end")({}, runtime.context);

	await vi.waitFor(() => {
		expect(runtime.setStatus).toHaveBeenCalledWith("kilo-usage-day", "💸 $2.00 today");
	});
});

test("switching providers prevents an in-flight balance refresh from republishing status", async () => {
	const balanceResponse = deferred<Response>();
	const runtime = createRuntime({ apiKey: "api-key", balanceResponse: balanceResponse.promise });

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	const turnEnd = handler(runtime.on, "turn_end")({}, runtime.context);
	runtime.context.model.provider = "other";
	await handler(runtime.on, "model_select")({ model: { provider: "other" } }, runtime.context);

	balanceResponse.resolve(new Response(JSON.stringify({ balance: 99.99 }), { status: 200 }));
	await turnEnd;
	expect(runtime.setStatus).not.toHaveBeenCalledWith("kilo-credits", "💰 $99.99");
});

test("switching providers prevents an in-flight usage refresh from republishing status", async () => {
	vi.stubEnv("KILO_PI_USAGE", "day");
	const usageResponse = deferred<Response>();
	const runtime = createRuntime({ apiKey: "api-key", usageResponse: usageResponse.promise });

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	await handler(runtime.on, "turn_end")({}, runtime.context);
	runtime.context.model.provider = "other";
	await handler(runtime.on, "model_select")({ model: { provider: "other" } }, runtime.context);

	usageResponse.resolve(
		new Response(
			JSON.stringify({ usage: [{ date: new Date().toISOString().slice(0, 10), total_cost: 3_000_000 }] }),
			{ status: 200 },
		),
	);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(runtime.setStatus).not.toHaveBeenCalledWith("kilo-usage-day", "💸 $3.00 today");
});

test("turn_end does not wait for an enabled usage response", async () => {
	vi.stubEnv("KILO_PI_USAGE", "day");
	const usageResponse = deferred<Response>();
	const runtime = createRuntime({ apiKey: "api-key", usageResponse: usageResponse.promise });

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	await expect(handler(runtime.on, "turn_end")({}, runtime.context)).resolves.toBeUndefined();
	expect(runtime.fetchMock.mock.calls.some(([url]) => String(url).includes("/usage?"))).toBe(true);

	usageResponse.resolve(
		new Response(
			JSON.stringify({ usage: [{ date: new Date().toISOString().slice(0, 10), total_cost: 3_000_000 }] }),
			{ status: 200 },
		),
	);
	await vi.waitFor(() => {
		expect(runtime.setStatus).toHaveBeenCalledWith("kilo-usage-day", "💸 $3.00 today");
	});
});

test("before_agent_start does not consume the notice for another provider", async () => {
	const runtime = createRuntime();

	await kiloExtension(extensionApi(vi.fn(), runtime.on));
	const beforeAgentStart = handler(runtime.on, "before_agent_start");
	await expect(beforeAgentStart({}, { model: { provider: "other" } })).resolves.toBeUndefined();
	await expect(beforeAgentStart({}, { model: { provider: "kilo" } })).resolves.toMatchObject({
		message: { customType: "kilo", display: true },
	});
});
