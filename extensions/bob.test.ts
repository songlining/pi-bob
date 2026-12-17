import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createServer as createNetServer } from "node:net";
import bobProvider, {
	applyBobAuthHeaders,
	browserCommand,
	buildModels,
	fetchBobBudget,
	fetchBobRoutingPair,
	parseBobModelCatalog,
	type BobDiscoveredModel,
} from "./bob.ts";

const ENV_KEYS = [
	"IBM_BOB_API",
	"IBM_BOB_API_KEY",
	"IBM_BOB_KEY",
	"IBM_BOB_AUTH_BASE_URL",
	"IBM_BOB_AUTH_SCHEME",
	"IBM_BOB_BASE_URL",
	"IBM_BOB_CONTEXT_WINDOW",
	"IBM_BOB_CREDITS_PER_MILLION",
	"IBM_BOB_DEBUG",
	"IBM_BOB_DISCOVER_MODELS",
	"IBM_BOB_FORCE_ADAPTIVE_THINKING",
	"IBM_BOB_HEADERS_JSON",
	"IBM_BOB_INPUT",
	"IBM_BOB_INSTANCE_ID",
	"IBM_BOB_MAX_TOKENS",
	"IBM_BOB_MAX_TOKENS_FIELD",
	"IBM_BOB_MODEL_DISCOVERY_TIMEOUT_MS",
	"IBM_BOB_MODELS",
	"IBM_BOB_LOGIN_TIMEOUT_MS",
	"IBM_BOB_SSO_PORT",
	"IBM_BOB_READ_BOBSHELL_SETTINGS",
	"IBM_BOB_REASONING",
	"IBM_BOB_REASONING_MODELS",
	"IBM_BOB_SUPPORTS_CACHE_CONTROL_ON_TOOLS",
	"IBM_BOB_SUPPORTS_DEVELOPER_ROLE",
	"IBM_BOB_SUPPORTS_EAGER_TOOL_INPUT_STREAMING",
	"IBM_BOB_SUPPORTS_LONG_CACHE_RETENTION",
	"IBM_BOB_SUPPORTS_REASONING_EFFORT",
	"IBM_BOB_SUPPORTS_STRICT_MODE",
	"IBM_BOB_SUPPORTS_USAGE_IN_STREAMING",
	"IBM_BOB_TEAM_ID",
	"IBM_BOB_TOKEN_REQUEST_TIMEOUT_MS",
	"IBM_BOB_PROFILE_FETCH_TIMEOUT_MS",
	"IBM_BOB_USER_AGENT",
	"IBM_BOB_WEB_LOGIN_URL",
	"IBM_BOB_ALLOW_EMPTY_SIGNATURE",
	"SSO_PORT",
] as const;

const originalFetch = globalThis.fetch;
const originalWarn = console.warn;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
	for (const key of ENV_KEYS) delete process.env[key];
	process.env.IBM_BOB_READ_BOBSHELL_SETTINGS = "false";
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	console.warn = originalWarn;
	for (const key of ENV_KEYS) {
		const value = originalEnv.get(key);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

function modelInfoPayload() {
	return {
		data: [
			{
				model_name: "premium-ide",
				litellm_params: { model: "bedrock/us.anthropic.claude-sonnet-4-6" },
				model_info: {
					max_input_tokens: 270_000,
					max_tokens: 64_000,
					supports_vision: true,
					supports_reasoning: true,
					input_cost_per_token: 0.0000027,
					output_cost_per_token: 0.0000135,
					cache_read_input_token_cost: 0.0000003,
					cache_creation_input_token_cost: 0.00000375,
				},
			},
			{
				model_name: "internal-only",
				litellm_params: { model: "secret/backend" },
				model_info: { exposed: false },
			},
			{
				model_name: "premium-ide",
				litellm_params: { model: "duplicate/backend" },
				model_info: { exposed: true },
			},
		],
	};
}

function bob2ModelInfoPayload() {
	// Observed bobshell 2.0.1 payload: no litellm_params, adds max_output_tokens
	// and supports_prompt_caching.
	return {
		data: [
			{
				model_name: "premium",
				model_info: {
					id: "4c6a576bda1095bb14c76f02c3661a9bd9429a9889d09f43fd41e3671a094668",
					max_tokens: 12_000,
					max_input_tokens: 200_000,
					max_output_tokens: 64_000,
					input_cost_per_token: 0,
					output_cost_per_token: 0,
					cache_creation_input_token_cost: 0,
					cache_read_input_token_cost: 0,
					supports_vision: true,
					supports_prompt_caching: true,
					completion_only: false,
				},
			},
		],
	};
}

async function availablePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createNetServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : undefined;
			server.close(() => (port ? resolve(port) : reject(new Error("No test port was allocated."))));
		});
	});
}

async function assertPortCanBeRebound(port: number): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const server = createNetServer();
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => server.close(() => resolve()));
	});
}

function captureProviderRegistration() {
	let registration: any;
	const handlers: Record<string, any> = {};
	const pi = {
		registerProvider(_id: string, config: unknown) {
			registration = config;
		},
		on(name: string, handler: unknown) {
			handlers[name] = handler;
		},
	} as ExtensionAPI;
	return {
		pi,
		handlers,
		get registration() {
			return registration;
		},
	};
}

describe("Bob model catalog", () => {
	test("parses visible LiteLLM models and converts per-token costs to per-million costs", () => {
		const models = parseBobModelCatalog(modelInfoPayload());
		expect(models).toHaveLength(1);
		expect(models[0]).toEqual({
			id: "premium-ide",
			backend: "bedrock/us.anthropic.claude-sonnet-4-6",
			reasoning: true,
			supportsVision: true,
			contextWindow: 270_000,
			maxTokens: 64_000,
			cost: { input: 2.7, output: 13.5, cacheRead: 0.3, cacheWrite: 3.75 },
		});
	});

	test("parses bobshell 2.x entries without litellm_params", () => {
		const models = parseBobModelCatalog(bob2ModelInfoPayload());
		expect(models).toHaveLength(1);
		expect(models[0]).toEqual({
			id: "premium",
			backend: "premium",
			reasoning: false,
			supportsVision: true,
			contextWindow: 200_000,
			maxTokens: 64_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
	});

	test("treats omitted exposed as visible while honoring explicit false", () => {
		const models = parseBobModelCatalog({
			data: [
				{
					model_name: "default-visible",
					litellm_params: { model: "backend/default" },
					model_info: {},
				},
				{
					model_name: "explicit-visible",
					litellm_params: { model: "backend/explicit" },
					model_info: { exposed: true },
				},
				{
					model_name: "hidden",
					litellm_params: { model: "backend/hidden" },
					model_info: { exposed: false },
				},
				{
					model_name: "malformed-visibility",
					litellm_params: { model: "backend/malformed" },
					model_info: { exposed: "false" },
				},
			],
		});

		expect(models.map(({ id }) => id)).toEqual(["default-visible", "explicit-visible"]);
	});

	test("rejects terminal control characters in catalog labels", () => {
		const models = parseBobModelCatalog({
			data: [
				{
					model_name: "safe-model",
					litellm_params: { model: "backend/safe" },
					model_info: {},
				},
				{
					model_name: "evil\u001b]52;c;clipboard\u0007",
					litellm_params: { model: "backend/evil" },
					model_info: {},
				},
			],
		});
		expect(models.map(({ id }) => id)).toEqual(["safe-model"]);
	});

	test("rejects catalogs when every model is hidden", () => {
		expect(() =>
			parseBobModelCatalog({
				data: [{ model_name: "hidden", model_info: { exposed: false }, litellm_params: { model: "x" } }],
			}),
		).toThrow("no visible models");
	});

	test("rejects catalogs containing only malformed visibility flags", () => {
		expect(() =>
			parseBobModelCatalog({
				data: [{ model_name: "bad", model_info: { exposed: "true" }, litellm_params: { model: "x" } }],
			}),
		).toThrow("no structurally valid model entries");
	});

	test("does not allow extreme token prices to become Infinity", () => {
		const payload = modelInfoPayload();
		payload.data[0]!.model_info.input_cost_per_token = Number.MAX_VALUE;
		expect(parseBobModelCatalog(payload)[0]?.cost.input).toBe(0);
	});

	test("uses default fallback models for empty discovered and configured lists", () => {
		process.env.IBM_BOB_MODELS = ",,,";
		expect(buildModels("openai-completions", []).map(({ id }) => id)).toEqual(["premium"]);
	});

	test("prices routes from the Bobcoin rate table when the catalog reports zero", () => {
		const discovered: BobDiscoveredModel[] = ["premium", "fast", "wxO-model", "unknown-route"].map((id) => ({
			id,
			backend: id,
			reasoning: false,
			supportsVision: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}));
		const costs = Object.fromEntries(
			buildModels("openai-completions", discovered).map((model) => [model.id, model.cost]),
		);
		// 2.0 Bobcoins/M at $0.50 each, charged identically in and out and for cache.
		expect(costs.premium).toEqual({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1 });
		expect(costs["wxO-model"]).toEqual({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1 });
		expect(costs.fast?.input).toBeCloseTo(0.4167, 4);
		expect(costs["unknown-route"]?.input).toBe(1);
		expect(buildModels("openai-completions", [])[0]?.cost.input).toBe(1);
	});

	test("keeps catalog prices and lets IBM_BOB_CREDITS_PER_MILLION override the table", () => {
		const discovered: BobDiscoveredModel[] = [
			{
				id: "premium",
				backend: "premium",
				reasoning: false,
				supportsVision: false,
				cost: { input: 2.7, output: 13.5, cacheRead: 0.3, cacheWrite: 3.75 },
			},
			{
				id: "fast",
				backend: "fast",
				reasoning: false,
				supportsVision: false,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		];
		expect(buildModels("openai-completions", discovered)[0]?.cost.output).toBe(13.5);
		process.env.IBM_BOB_CREDITS_PER_MILLION = "4";
		expect(buildModels("openai-completions", discovered)[1]?.cost).toEqual({
			input: 2,
			output: 2,
			cacheRead: 2,
			cacheWrite: 2,
		});
	});

	test("fills only the zero buckets when the catalog prices a route partially", () => {
		const discovered: BobDiscoveredModel[] = [
			{
				id: "premium",
				backend: "premium",
				reasoning: false,
				supportsVision: false,
				cost: { input: 2.7, output: 0, cacheRead: 0, cacheWrite: 3.75 },
			},
		];
		expect(buildModels("openai-completions", discovered)[0]?.cost).toEqual({
			input: 2.7,
			output: 1,
			cacheRead: 1,
			cacheWrite: 3.75,
		});
	});

	test("ignores an unparseable IBM_BOB_CREDITS_PER_MILLION and accepts zero", () => {
		process.env.IBM_BOB_CREDITS_PER_MILLION = "4abc";
		expect(buildModels("openai-completions", [])[0]?.cost.input).toBe(1);
		process.env.IBM_BOB_CREDITS_PER_MILLION = "0";
		expect(buildModels("openai-completions", [])[0]?.cost.input).toBe(0);
	});

	test("lets explicit environment metadata override discovered values", () => {
		process.env.IBM_BOB_CONTEXT_WINDOW = "123456";
		process.env.IBM_BOB_MAX_TOKENS = "4321";
		process.env.IBM_BOB_INPUT = "text";
		process.env.IBM_BOB_REASONING = "false";
		const discovered: BobDiscoveredModel[] = [
			{
				id: "premium-ide",
				backend: "bedrock/claude",
				reasoning: true,
				supportsVision: true,
				contextWindow: 270_000,
				maxTokens: 64_000,
				cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			},
		];
		const [model] = buildModels("openai-completions", discovered);
		expect(model.contextWindow).toBe(123456);
		expect(model.maxTokens).toBe(4321);
		expect(model.input).toEqual(["text"]);
		expect(model.reasoning).toBe(false);
	});
});

describe("inference authentication", () => {
	const ssoToken = `header.${Buffer.from(JSON.stringify({ exp: 2_000_000_000 })).toString("base64url")}.signature`;

	test("rewrites an OpenAI adapter bearer header for an opaque Bob API key", () => {
		const headers: Record<string, string | null | undefined> = { authorization: "Bearer selected-api-key" };
		applyBobAuthHeaders(headers);
		expect(headers.authorization).toBeNull();
		expect(headers.Authorization).toBe("Apikey selected-api-key");
	});

	test("keeps the resolved SSO JWT as Bearer even when an environment API key also exists", () => {
		process.env.IBM_BOB_API_KEY = "different-environment-key";
		const headers = { Authorization: `Bearer ${ssoToken}` };
		applyBobAuthHeaders(headers);
		expect(headers.Authorization).toBe(`Bearer ${ssoToken}`);
	});

	test("converts Anthropic x-api-key authentication for API keys and SSO", () => {
		const apiKeyHeaders: Record<string, string | null> = { "x-api-key": "selected-api-key" };
		applyBobAuthHeaders(apiKeyHeaders);
		expect(apiKeyHeaders["x-api-key"]).toBeNull();
		expect(apiKeyHeaders.Authorization).toBe("Apikey selected-api-key");

		const ssoHeaders: Record<string, string | null> = { "x-api-key": ssoToken };
		applyBobAuthHeaders(ssoHeaders);
		expect(ssoHeaders["x-api-key"]).toBeNull();
		expect(ssoHeaders.Authorization).toBe(`Bearer ${ssoToken}`);
	});

	test("honors an explicit Bearer override for opaque credentials", () => {
		process.env.IBM_BOB_AUTH_SCHEME = "Bearer";
		const headers = { Authorization: "Bearer opaque-bearer-token" };
		applyBobAuthHeaders(headers);
		expect(headers.Authorization).toBe("Bearer opaque-bearer-token");
	});

	for (const [api, expectedPath] of [
		["openai-completions", "/inference/v1/chat/completions"],
		["openai-responses", "/inference/v1/responses"],
		["anthropic-messages", "/inference/v1/messages"],
	] as const) {
		test(`sends only Apikey auth through the ${api} adapter`, async () => {
			process.env.IBM_BOB_API = api;
			process.env.IBM_BOB_API_KEY = "adapter-test-key";
			process.env.IBM_BOB_DISCOVER_MODELS = "false";
			let request: Request | undefined;
			globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
				request = new Request(input, init);
				return new Response(JSON.stringify({ error: { message: "expected test stop" } }), {
					status: 401,
					headers: { "Content-Type": "application/json" },
				});
			}) as unknown as typeof fetch;

			const captured = captureProviderRegistration();
			await bobProvider(captured.pi);
			const config = captured.registration.models[0];
			const model = {
				...config,
				api: captured.registration.api,
				provider: "ibm-bob",
				baseUrl: captured.registration.baseUrl,
			};
			const stream = captured.registration.streamSimple(
				model,
				{ messages: [{ role: "user", content: "test", timestamp: Date.now() }] },
				{ apiKey: "adapter-test-key" },
			);
			for await (const _event of stream) {
				// Consume the expected authentication error so the adapter finalizes.
			}

			expect(new URL(request!.url).pathname).toBe(expectedPath);
			expect(request!.headers.get("authorization")).toBe("Apikey adapter-test-key");
			expect(request!.headers.has("x-api-key")).toBe(false);
		});
	}
});

describe("provider discovery", () => {
	test("discovers API-key models during startup using the Apikey scheme", async () => {
		process.env.IBM_BOB_API_KEY = "test-api-key";
		let requestUrl = "";
		let requestHeaders: Record<string, string> = {};
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			requestUrl = String(input);
			requestHeaders = init?.headers as Record<string, string>;
			return new Response(JSON.stringify(modelInfoPayload()), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as unknown as typeof fetch;

		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);

		expect(requestUrl).toBe("https://api.us-east.bob.ibm.com/inference/v1/model/info");
		expect(requestHeaders.Authorization).toBe("Apikey test-api-key");
		expect(captured.registration.api).toBe("ibm-bob-compatible");
		expect(captured.registration.apiKey).toBe("$IBM_BOB_API_KEY");
		expect(captured.registration.headers.Authorization).toBeUndefined();
		expect(captured.registration.models.map((model: any) => model.id)).toEqual(["premium-ide"]);
		expect(captured.registration.models[0].contextWindow).toBe(270_000);
	});

	test("uses the stored SSO catalog when it is Pi's active credential over an environment key", async () => {
		process.env.IBM_BOB_API_KEY = "test-api-key";
		globalThis.fetch = (async () =>
			new Response(JSON.stringify(modelInfoPayload()), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch;
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		const staleSsoCatalog: BobDiscoveredModel[] = [
			{
				id: "stale-sso-model",
				backend: "backend/stale",
				reasoning: false,
				supportsVision: false,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		];

		const apiKeyModels = captured.registration.models.map((model: any) => ({
			...model,
			provider: "ibm-bob",
			api: captured.registration.api,
			baseUrl: captured.registration.baseUrl,
		}));
		const modified = captured.registration.oauth.modifyModels(apiKeyModels, {
			access: "stored-sso-token",
			refresh: "stored-refresh",
			expires: Date.now() + 60_000,
			bobModelCatalog: staleSsoCatalog,
		});
		expect(modified.map((model: any) => model.id)).toEqual(["stale-sso-model"]);
	});

	test("uses fallback models for stored SSO credentials that have no cached catalog", async () => {
		process.env.IBM_BOB_API_KEY = "test-api-key";
		globalThis.fetch = (async () =>
			new Response(JSON.stringify(modelInfoPayload()), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch;
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		const apiKeyModels = captured.registration.models.map((model: any) => ({
			...model,
			provider: "ibm-bob",
			api: captured.registration.api,
			baseUrl: captured.registration.baseUrl,
		}));

		const modified = captured.registration.oauth.modifyModels(apiKeyModels, {
			access: "stored-sso-token",
			refresh: "stored-refresh",
			expires: Date.now() + 60_000,
		});
		expect(modified.map((model: any) => model.id)).toEqual(["premium"]);
	});

	test("accepts IBM_BOB_KEY as an API-key alias", async () => {
		process.env.IBM_BOB_KEY = "alias-key";
		globalThis.fetch = (async () =>
			new Response(JSON.stringify(modelInfoPayload()), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch;
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		expect(captured.registration.apiKey).toBe("$IBM_BOB_KEY");
		expect(captured.registration.headers.Authorization).toBeUndefined();
	});

	test("falls back to configured models when discovery fails without logging terminal controls", async () => {
		process.env.IBM_BOB_API_KEY = "test-api-key";
		process.env.IBM_BOB_MODELS = "manual-model";
		globalThis.fetch = (async () => new Response("unavailable\u001b]52;c;clipboard\u0007", { status: 503 })) as unknown as typeof fetch;
		let warning = "";
		console.warn = (message) => {
			warning = String(message);
		};
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		expect(captured.registration.models.map((model: any) => model.id)).toEqual(["manual-model"]);
		expect(warning).not.toContain("\u001b");
		expect(warning).not.toContain("\u0007");
		expect(warning).toContain("\\u001b");
	});

	test("falls back when model-info contains only malformed entries", async () => {
		process.env.IBM_BOB_API_KEY = "test-api-key";
		process.env.IBM_BOB_MODELS = "manual-model";
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ data: [{}] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch;
		console.warn = () => {};

		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		expect(captured.registration.models.map((model: any) => model.id)).toEqual(["manual-model"]);
	});

	test("uses fallback models when a stored SSO catalog is malformed", async () => {
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		const existingModels = captured.registration.models.map((model: any) => ({
			...model,
			provider: "ibm-bob",
			api: captured.registration.api,
			baseUrl: captured.registration.baseUrl,
		}));
		const modified = captured.registration.oauth.modifyModels(existingModels, {
			access: "stored-sso-token",
			refresh: "stored-refresh",
			expires: Date.now() + 60_000,
			bobModelCatalog: [{ id: "\u001b]52;c;bad\u0007", backend: "backend/bad", cost: {} }],
		});
		expect(modified.map((model: any) => model.id)).toEqual(["premium"]);
	});

	test("falls back after model discovery times out", async () => {
		process.env.IBM_BOB_API_KEY = "test-api-key";
		process.env.IBM_BOB_MODEL_DISCOVERY_TIMEOUT_MS = "20";
		globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
			})) as unknown as typeof fetch;
		console.warn = () => {};
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		expect(captured.registration.models.map((model: any) => model.id)).toEqual(["premium"]);
	});

	test("uses fallback models when every discovered model is hidden", async () => {
		process.env.IBM_BOB_API_KEY = "test-api-key";
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					data: [
						{ model_name: "premium", litellm_params: { model: "backend/premium" }, model_info: { exposed: false } },
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;

		console.warn = () => {};
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		expect(captured.registration.models.map((model: any) => model.id)).toEqual(["premium"]);
	});

	test("completes browser SSO callback, token exchange, and catalog discovery", async () => {
		const port = await availablePort();
		process.env.IBM_BOB_SSO_PORT = String(port);
		const calls: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input);
			calls.push(url);
			if (url.endsWith("/authn/v1/auth/token")) {
				return new Response(JSON.stringify({ token: "login-sso-token", refresh_token: "login-refresh", expires_in: 3600 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.endsWith("/admin/v1/profile")) {
				return new Response(
					JSON.stringify({
						instances: [{ instance_id: "inst-1", instance_status: "active", teams: [{ id: "team-1" }] }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url.endsWith("/inference/v1/model/info")) {
				return new Response(JSON.stringify(modelInfoPayload()), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected mocked request: ${url}`);
		}) as unknown as typeof fetch;

		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		const credentials = await captured.registration.oauth.login({
			onAuth({ url }: { url: string }) {
				const loginUrl = new URL(url);
				const callbackUrl = new URL(loginUrl.searchParams.get("callback_uri")!);
				callbackUrl.searchParams.set("state", loginUrl.searchParams.get("state")!);
				callbackUrl.searchParams.set("code", "browser-code");
				queueMicrotask(() => void originalFetch(callbackUrl));
			},
		});

		expect(credentials.access).toBe("login-sso-token");
		expect(credentials.refresh).toBe("login-refresh");
		expect(credentials.bobModelCatalog).toHaveLength(1);
		expect(credentials.bobRoutingPair).toEqual({ instanceId: "inst-1", teamId: "team-1" });
		expect(calls).toEqual([
			"https://api.us-east.bob.ibm.com/authn/v1/auth/token",
			"https://api.us-east.bob.ibm.com/admin/v1/profile",
			"https://api.us-east.bob.ibm.com/inference/v1/model/info",
		]);
	});

	test("rejects a forged callback state without exchanging a token", async () => {
		const port = await availablePort();
		process.env.IBM_BOB_SSO_PORT = String(port);
		let tokenCalls = 0;
		globalThis.fetch = (async (input: string | URL | Request) => {
			if (String(input).endsWith("/authn/v1/auth/token")) tokenCalls++;
			throw new Error(`Unexpected mocked request: ${String(input)}`);
		}) as unknown as typeof fetch;
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		let callbackResponse: Promise<Response> | undefined;
		const login = captured.registration.oauth.login({
			onAuth({ url }: { url: string }) {
				const loginUrl = new URL(url);
				const callbackUrl = new URL(loginUrl.searchParams.get("callback_uri")!);
				callbackUrl.searchParams.set("state", "forged-state");
				callbackUrl.searchParams.set("code", "browser-code");
				callbackResponse = originalFetch(callbackUrl);
			},
		});

		await expect(login).rejects.toThrow("Invalid state parameter");
		expect((await callbackResponse)?.status).toBe(400);
		expect(tokenCalls).toBe(0);
		await assertPortCanBeRebound(port);
	});

	test("closes the browser callback server after login timeout", async () => {
		const port = await availablePort();
		process.env.IBM_BOB_SSO_PORT = String(port);
		process.env.IBM_BOB_LOGIN_TIMEOUT_MS = "20";
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);

		await expect(captured.registration.oauth.login({ onAuth() {} })).rejects.toThrow("timed out");
		await assertPortCanBeRebound(port);
	});

	test("times out stalled SSO token requests", async () => {
		process.env.IBM_BOB_TOKEN_REQUEST_TIMEOUT_MS = "20";
		globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
			})) as unknown as typeof fetch;
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);

		await expect(
			captured.registration.oauth.refreshToken({
				access: "old-sso-token",
				refresh: "refresh-token",
				expires: 0,
			}),
		).rejects.toThrow("timed out after 20ms");
	});

	test("sanitizes terminal controls in SSO token errors", async () => {
		globalThis.fetch = (async () =>
			new Response("denied\u001b]52;c;clipboard\u0007", { status: 503 })) as unknown as typeof fetch;
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);

		try {
			await captured.registration.oauth.refreshToken({
				access: "old-sso-token",
				refresh: "refresh-token",
				expires: 0,
			});
			throw new Error("Expected refreshToken to reject.");
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			expect(message).not.toContain("\u001b");
			expect(message).not.toContain("\u0007");
			expect(message).toContain("\\u001b");
		}
	});

	test("refreshes and restores an SSO catalog with Bearer routing headers", async () => {
		process.env.IBM_BOB_INSTANCE_ID = "instance-1";
		process.env.IBM_BOB_TEAM_ID = "team-1";
		const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, headers: init?.headers as Record<string, string> | undefined });
			if (url.endsWith("/authn/v1/auth/refresh")) {
				return new Response(JSON.stringify({ token: "fresh-sso-token", expires_in: 3600 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			// model/info only — no profile call expected because env vars supply routing.
			return new Response(JSON.stringify(modelInfoPayload()), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as unknown as typeof fetch;

		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		const credentials = await captured.registration.oauth.refreshToken({
			access: "old-sso-token",
			refresh: "refresh-token",
			expires: 0,
		});
		const modelCall = calls.find((call) => call.url.endsWith("/inference/v1/model/info"));
		expect(modelCall?.headers?.Authorization).toBe("Bearer fresh-sso-token");
		expect(modelCall?.headers?.["x-instance-id"]).toBe("instance-1");
		expect(modelCall?.headers?.["x-team-id"]).toBe("team-1");
		// Env vars supply both instance and team, so no profile call should be made.
		expect(calls.map((c) => c.url)).toEqual([
			"https://api.us-east.bob.ibm.com/authn/v1/auth/refresh",
			"https://api.us-east.bob.ibm.com/inference/v1/model/info",
		]);
		expect(credentials.bobModelCatalog).toHaveLength(1);

		const existingModels = [
			{
				id: "premium",
				name: "fallback",
				api: "openai-completions",
				provider: "ibm-bob",
				baseUrl: "https://example.test",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8192,
			},
			{
				id: "other-model",
				name: "other",
				api: "openai-completions",
				provider: "other-provider",
				baseUrl: "https://example.test",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1000,
				maxTokens: 100,
			},
		];
		const modified = captured.registration.oauth.modifyModels(existingModels, credentials);
		expect(modified.map((model: any) => `${model.provider}/${model.id}`)).toEqual([
			"other-provider/other-model",
			"ibm-bob/premium-ide",
		]);
		// Routing headers must be stamped on the discovered model.
		const bobModel = modified.find((m: any) => m.provider === "ibm-bob");
		expect(bobModel?.headers?.["x-instance-id"]).toBe("instance-1");
		expect(bobModel?.headers?.["x-team-id"]).toBe("team-1");
	});

	test("preserves the previous SSO catalog when rediscovery fails", async () => {
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith("/authn/v1/auth/refresh")) {
				return new Response(JSON.stringify({ token: "fresh-sso-token", expires_in: 3600 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response("unavailable", { status: 503 });
		}) as unknown as typeof fetch;
		console.warn = () => {};
		const previousCatalog = parseBobModelCatalog(modelInfoPayload());
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);

		const credentials = await captured.registration.oauth.refreshToken({
			access: "old-sso-token",
			refresh: "refresh-token",
			expires: 0,
			bobModelCatalog: previousCatalog,
		});
		expect(credentials.bobModelCatalog).toEqual(previousCatalog);
	});

	test("preserves the previous SSO catalog when rediscovery is malformed", async () => {
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith("/authn/v1/auth/refresh")) {
				return new Response(JSON.stringify({ token: "fresh-sso-token", expires_in: 3600 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response(JSON.stringify({ data: [{}] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as unknown as typeof fetch;
		console.warn = () => {};
		const previousCatalog = parseBobModelCatalog(modelInfoPayload());
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);

		const credentials = await captured.registration.oauth.refreshToken({
			access: "old-sso-token",
			refresh: "refresh-token",
			expires: 0,
			bobModelCatalog: previousCatalog,
		});
		expect(credentials.bobModelCatalog).toEqual(previousCatalog);
	});

	test("fetchBobRoutingPair returns instance and team from the profile endpoint", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					instances: [
						{ instance_id: "inst-suspended", instance_status: "suspended", teams: [{ id: "team-suspended" }] },
						{ instance_id: "inst-active", instance_status: "active", teams: [{ id: "team-active" }] },
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		const pair = await fetchBobRoutingPair("test-token");
		expect(pair).toEqual({ instanceId: "inst-active", teamId: "team-active" });
	});

	test("fetchBobRoutingPair keeps an active instance that has no team", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({ instances: [{ instance_id: "inst-1", instance_status: "active", teams: [] }] }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		console.warn = () => {};
		const pair = await fetchBobRoutingPair("test-token");
		expect(pair).toEqual({ instanceId: "inst-1" });
	});

	test("fetchBobRoutingPair returns undefined when no instance is active", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					instances: [
						{ instance_id: "inst-1", instance_status: "suspended", teams: [{ id: "t" }] },
						{ instance_id: "inst-2", instance_status: "deleted", teams: [{ id: "t" }] },
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		console.warn = () => {};
		expect(await fetchBobRoutingPair("test-token")).toBeUndefined();
	});

	test("fetchBobRoutingPair requests the profile endpoint with a GET and a bearer token", async () => {
		let request: Request | undefined;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			request = new Request(input, init);
			return new Response(
				JSON.stringify({ instances: [{ instance_id: "i", instance_status: "active", teams: [{ id: "t" }] }] }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch;
		await fetchBobRoutingPair("routing-token");
		expect(new URL(request!.url).pathname).toBe("/admin/v1/profile");
		expect(request!.method).toBe("GET");
		expect(request!.headers.get("authorization")).toBe("Bearer routing-token");
		expect(request!.headers.get("user-agent")).toContain("pi-bob/");
	});

	test("fetchBobRoutingPair returns undefined when the request throws", async () => {
		globalThis.fetch = (async () => {
			throw new Error("connection reset");
		}) as unknown as typeof fetch;
		console.warn = () => {};
		expect(await fetchBobRoutingPair("test-token")).toBeUndefined();
	});

	test("fetchBobRoutingPair returns undefined on a non-200 response", async () => {
		globalThis.fetch = (async () => new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
		const pair = await fetchBobRoutingPair("test-token");
		expect(pair).toBeUndefined();
	});

	test("fetchBobBudget returns percentage, usage, and limit for the active team", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					instances: [
						{
							instance_id: "inst-1",
							instance_status: "active",
							teams: [{ id: "team-1", usage: 9, budget_limit: 100 }],
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		const budget = await fetchBobBudget("test-token");
		expect(budget).toEqual({ percentage: 91, usage: 9, budgetLimit: 100 });
	});

	test("fetchBobBudget computes correct percentage at the warn boundary (3%)", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					instances: [{ instance_id: "i", instance_status: "active", teams: [{ id: "t", usage: 97, budget_limit: 100 }] }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		const budget = await fetchBobBudget("test-token");
		expect(budget?.percentage).toBe(3);
	});

	test("fetchBobBudget returns negative percentage when over budget", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					instances: [{ instance_id: "i", instance_status: "active", teams: [{ id: "t", usage: 110, budget_limit: 100 }] }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		const budget = await fetchBobBudget("test-token");
		expect(budget?.percentage).toBeLessThan(0);
	});

	test("fetchBobBudget returns percentage 100 when budget_limit is absent (unlimited)", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					instances: [{ instance_id: "i", instance_status: "active", teams: [{ id: "t", usage: 50 }] }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		const budget = await fetchBobBudget("test-token");
		expect(budget).toEqual({ percentage: 100, usage: 50, budgetLimit: undefined });
	});

	test("fetchBobBudget matches the specified routing pair instance and team", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					instances: [
						{
							instance_id: "inst-other",
							instance_status: "active",
							teams: [{ id: "team-other", usage: 1, budget_limit: 10 }],
						},
						{
							instance_id: "inst-target",
							instance_status: "active",
							teams: [
								{ id: "team-other", usage: 2, budget_limit: 10 },
								{ id: "team-target", usage: 5, budget_limit: 100 },
							],
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		const budget = await fetchBobBudget("test-token", { instanceId: "inst-target", teamId: "team-target" });
		expect(budget).toEqual({ percentage: 95, usage: 5, budgetLimit: 100 });
	});

	test("fetchBobBudget returns undefined when teamId is specified but not found", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					instances: [{ instance_id: "i", instance_status: "active", teams: [{ id: "team-1", usage: 5, budget_limit: 100 }] }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		const budget = await fetchBobBudget("test-token", { instanceId: "i", teamId: "team-missing" });
		expect(budget).toBeUndefined();
	});

	test("fetchBobBudget returns undefined on a non-200 response", async () => {
		globalThis.fetch = (async () => new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
		console.warn = () => {};
		const budget = await fetchBobBudget("test-token");
		expect(budget).toBeUndefined();
	});

	test("fetchBobBudget skips suspended instances", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					instances: [
						{ instance_id: "inst-susp", instance_status: "suspended", teams: [{ id: "t", usage: 1, budget_limit: 10 }] },
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		const budget = await fetchBobBudget("test-token");
		expect(budget).toBeUndefined();
	});

	test("fetchBobBudget requests the profile endpoint with a GET and a bearer token", async () => {
		let request: Request | undefined;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			request = new Request(input, init);
			return new Response(
				JSON.stringify({ instances: [{ instance_id: "i", instance_status: "active", teams: [{ id: "t", usage: 5, budget_limit: 100 }] }] }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch;
		await fetchBobBudget("budget-token");
		expect(request).toBeDefined();
		expect(new URL(request!.url).pathname).toBe("/admin/v1/profile");
		expect(request!.method).toBe("GET");
		expect(request!.headers.get("authorization")).toBe("Bearer budget-token");
		expect(request!.headers.get("accept")).toBe("application/json");
		// Cloudflare answers a request with no User-Agent with a 403 HTML page.
		expect(request!.headers.get("user-agent")).toContain("pi-bob/");
		expect(new URL(request!.url).origin).toBe("https://api.us-east.bob.ibm.com");
	});

	test("fetchBobBudget ignores a team whose usage is not a number", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({ instances: [{ instance_id: "i", instance_status: "active", teams: [{ id: "t", usage: "7", budget_limit: 100 }] }] }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		expect(await fetchBobBudget("test-token")).toBeUndefined();
	});

	test("fetchBobBudget returns undefined when the instance has no teams", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({ instances: [{ instance_id: "i", instance_status: "active", teams: [] }] }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		expect(await fetchBobBudget("test-token")).toBeUndefined();
	});

	test("fetchBobBudget returns undefined when the routing pair's instance is absent", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({ instances: [{ instance_id: "i", instance_status: "active", teams: [{ id: "t", usage: 5, budget_limit: 100 }] }] }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		expect(await fetchBobBudget("test-token", { instanceId: "other" })).toBeUndefined();
	});

	test("fetchBobBudget returns undefined when the body carries no instances array", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ user_id: "u" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch;
		expect(await fetchBobBudget("test-token")).toBeUndefined();
	});

	test("fetchBobBudget reports 100% remaining for zero usage and treats a zero limit as unlimited", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({ instances: [{ instance_id: "i", instance_status: "active", teams: [{ id: "t", usage: 0, budget_limit: 0 }] }] }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		expect(await fetchBobBudget("test-token")).toEqual({ percentage: 100, usage: 0, budgetLimit: undefined });
	});

	test("fetchBobBudget swallows a thrown request", async () => {
		globalThis.fetch = (async () => {
			throw new Error("connection reset");
		}) as unknown as typeof fetch;
		expect(await fetchBobBudget("test-token")).toBeUndefined();
	});

	test("fetchBobBudget abandons a stalled profile request on its timeout", async () => {
		process.env.IBM_BOB_PROFILE_FETCH_TIMEOUT_MS = "5";
		let aborted = false;
		globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					aborted = true;
					reject(new Error("aborted"));
				});
			})) as unknown as typeof fetch;
		expect(await fetchBobBudget("test-token")).toBeUndefined();
		// Prove the abort fired, not that some unrelated error returned undefined.
		expect(aborted).toBe(true);
	});

	test("env vars win over profile-discovered routing pair in modifyModels", async () => {
		process.env.IBM_BOB_INSTANCE_ID = "env-instance";
		process.env.IBM_BOB_TEAM_ID = "env-team";
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		const existingModels = [
			{
				id: "premium",
				name: "IBM Bob Premium",
				api: "openai-completions",
				provider: "ibm-bob",
				baseUrl: "https://api.us-east.bob.ibm.com/inference/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8192,
			},
		];
		const credentials = {
			access: "sso-token",
			refresh: "refresh",
			expires: Date.now() + 60_000,
			// Profile-discovered pair that env should override.
			bobRoutingPair: { instanceId: "profile-instance", teamId: "profile-team" },
		};
		const modified = captured.registration.oauth.modifyModels(existingModels, credentials);
		const bobModel = modified.find((m: any) => m.provider === "ibm-bob");
		expect(bobModel?.headers?.["x-instance-id"]).toBe("env-instance");
		expect(bobModel?.headers?.["x-team-id"]).toBe("env-team");
	});

	test("profile-discovered routing pair is stamped on models via modifyModels", async () => {
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		const existingModels = [
			{
				id: "premium",
				name: "IBM Bob Premium",
				api: "openai-completions",
				provider: "ibm-bob",
				baseUrl: "https://api.us-east.bob.ibm.com/inference/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8192,
			},
		];
		const credentials = {
			access: "sso-token",
			refresh: "refresh",
			expires: Date.now() + 60_000,
			bobRoutingPair: { instanceId: "inst-profile", teamId: "team-profile" },
		};
		const modified = captured.registration.oauth.modifyModels(existingModels, credentials);
		const bobModel = modified.find((m: any) => m.provider === "ibm-bob");
		expect(bobModel?.headers?.["x-instance-id"]).toBe("inst-profile");
		expect(bobModel?.headers?.["x-team-id"]).toBe("team-profile");
	});
});

describe("budget footer and feedback prompt", () => {
	const jwt = `header.${Buffer.from(JSON.stringify({ exp: 2_000_000_000 })).toString("base64url")}.signature`;

	const profile = (team: Record<string, unknown>) =>
		new Response(
			JSON.stringify({
				instances: [{ instance_id: "inst-1", instance_status: "active", teams: [{ id: "team-1", ...team }] }],
			}),
			{ status: 200, headers: { "Content-Type": "application/json" } },
		);

	const context = (overrides: { model?: unknown; confirm?: boolean; hasUI?: boolean } = {}) => {
		const statuses: string[] = [];
		const confirms: Array<{ title: string; message: string; options: unknown }> = [];
		const ctx = {
			hasUI: overrides.hasUI ?? true,
			mode: "tui",
			model: "model" in overrides ? overrides.model : { provider: "ibm-bob" },
			ui: {
				setStatus: (_key: string, text: string | undefined) => statuses.push(text ?? ""),
				confirm: async (title: string, message: string, options?: unknown) => {
					confirms.push({ title, message, options });
					return overrides.confirm ?? false;
				},
			},
			modelRegistry: { getApiKeyForProvider: async () => jwt },
		};
		return { ctx, statuses, confirms };
	};

	// Handlers are fire-and-forget, so wait on the observable effect instead of sleeping.
	async function settle(statuses: string[], confirms: unknown[], label: string) {
		const deadline = Date.now() + 1000;
		const before = confirms.length;
		while (confirms.length === before) {
			await new Promise((resolve) => setTimeout(resolve, 5));
			// A handler that finishes without prompting still updates the footer first.
			if (statuses.length > 0 && Date.now() > deadline - 900) break;
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		}
	}

	async function handlers() {
		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		return captured.handlers;
	}

	// Counts profile requests so a guard test can prove nothing was fetched.
	function countingFetch(team: Record<string, unknown>) {
		const requests: string[] = [];
		const fetchFn = (async (input: string | URL | Request) => {
			requests.push(String(input));
			return profile(team);
		}) as unknown as typeof fetch;
		globalThis.fetch = fetchFn;
		return requests;
	}

	test("shows the balance remaining in the footer", async () => {
		globalThis.fetch = (async () => profile({ usage: 58, budget_limit: 100 })) as unknown as typeof fetch;
		const h = await handlers();
		const { ctx, statuses } = context();
		h.session_start({ reason: "startup" }, ctx);
		await settle(statuses, [], "footer status");
		expect(statuses).toEqual(["🪙 BobCoins: 42% remaining"]);
	});

	test("warns below the 3% threshold", async () => {
		globalThis.fetch = (async () => profile({ usage: 98, budget_limit: 100 })) as unknown as typeof fetch;
		const h = await handlers();
		const { ctx, statuses } = context();
		h.session_start({ reason: "startup" }, ctx);
		await settle(statuses, [], "footer status");
		expect(statuses).toEqual(["⚠️ BobCoins: 2% remaining"]);
	});

	test("reports an exhausted allowance with the raw figures", async () => {
		globalThis.fetch = (async () => profile({ usage: 110, budget_limit: 100 })) as unknown as typeof fetch;
		const h = await handlers();
		const { ctx, statuses } = context();
		h.session_start({ reason: "startup" }, ctx);
		await settle(statuses, [], "footer status");
		expect(statuses).toEqual(["⚠️ BobCoins: exhausted (110/100)"]);
	});

	test("exactly 3% is healthy, not low, and does not prompt", async () => {
		globalThis.fetch = (async () => profile({ usage: 97, budget_limit: 100 })) as unknown as typeof fetch;
		const h = await handlers();
		const { ctx, statuses, confirms } = context();
		h.session_start({ reason: "startup" }, ctx);
		await settle(statuses, confirms, "footer status");
		expect(statuses).toEqual(["🪙 BobCoins: 3% remaining"]);
		expect(confirms).toHaveLength(0);
	});

	test("offers feedback below the threshold, once per session", async () => {
		globalThis.fetch = (async () => profile({ usage: 98, budget_limit: 100 })) as unknown as typeof fetch;
		const h = await handlers();
		const { ctx, confirms } = context();
		h.session_start({ reason: "startup" }, ctx);
		await settle([], confirms, "first prompt");
		expect(confirms).toHaveLength(1);
		expect(confirms[0].title).toContain("almost gone");
		expect(confirms[0].message).toContain("https://bob.ibm.com");
		expect(confirms[0].options).toEqual({ timeout: 60_000 });

		// A later turn must not ask again within the same session.
		h.agent_settled({}, ctx);
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(confirms).toHaveLength(1);
	});

	test("asks again in a new session, because the one-shot flag is reset", async () => {
		globalThis.fetch = (async () => profile({ usage: 98, budget_limit: 100 })) as unknown as typeof fetch;
		const h = await handlers();
		const { ctx, confirms } = context();
		h.session_start({ reason: "startup" }, ctx);
		await settle([], confirms, "first prompt");
		h.session_start({ reason: "new" }, ctx);
		await settle([], confirms, "prompt after the new session");
		expect(confirms).toHaveLength(2);
	});

	test("does not prompt while comfortably within the allowance", async () => {
		const requests = countingFetch({ usage: 10, budget_limit: 100 });
		const h = await handlers();
		const { ctx, statuses, confirms } = context();
		h.session_start({ reason: "startup" }, ctx);
		await settle(statuses, confirms, "footer status");
		expect(requests).toHaveLength(1);
		expect(statuses).toEqual(["🪙 BobCoins: 90% remaining"]);
		expect(confirms).toHaveLength(0);
	});

	test("a 402 refreshes the footer and prompts when the allowance is spent", async () => {
		globalThis.fetch = (async () => profile({ usage: 100, budget_limit: 100 })) as unknown as typeof fetch;
		const h = await handlers();
		const { ctx, statuses, confirms } = context();
		h.after_provider_response({ status: 402, headers: {} }, ctx);
		await settle(statuses, confirms, "prompt on 402");
		expect(statuses).toEqual(["⚠️ BobCoins: exhausted (100/100)"]);
		expect(confirms).toHaveLength(1);
	});

	test("a 402 stays silent when the profile shows a healthy allowance", async () => {
		// A bad x-team-id also returns 402; the profile is what decides.
		const requests = countingFetch({ usage: 5, budget_limit: 100 });
		const h = await handlers();
		const { ctx, statuses, confirms } = context();
		h.after_provider_response({ status: 402, headers: {} }, ctx);
		await settle(statuses, confirms, "footer refresh");
		expect(requests).toHaveLength(1);
		expect(statuses).toEqual(["🪙 BobCoins: 95% remaining"]);
		expect(confirms).toHaveLength(0);
	});

	test("ignores every non-402 response without touching the profile", async () => {
		for (const status of [200, 201, 401, 403, 429, 500, 503]) {
			const requests = countingFetch({ usage: 98, budget_limit: 100 });
			const h = await handlers();
			const { ctx, statuses, confirms } = context();
			h.after_provider_response({ status, headers: {} }, ctx);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(requests).toHaveLength(0);
			expect(statuses).toHaveLength(0);
			expect(confirms).toHaveLength(0);
		}
	});

	test("a 402 from another provider or with no model never prompts", async () => {
		for (const model of [{ provider: "anthropic" }, undefined]) {
			const requests = countingFetch({ usage: 98, budget_limit: 100 });
			const h = await handlers();
			const { ctx, statuses, confirms } = context({ model });
			h.after_provider_response({ status: 402, headers: {} }, ctx);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(requests).toHaveLength(0);
			expect(statuses).toHaveLength(0);
			expect(confirms).toHaveLength(0);
		}
	});

	test("agent_settled ignores turns that did not run on Bob", async () => {
		const requests = countingFetch({ usage: 98, budget_limit: 100 });
		const h = await handlers();
		const { ctx, statuses } = context({ model: { provider: "anthropic" } });
		h.agent_settled({}, ctx);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(requests).toHaveLength(0);
		expect(statuses).toHaveLength(0);
	});

	test("agent_settled refreshes the footer when the turn ran on Bob", async () => {
		globalThis.fetch = (async () => profile({ usage: 20, budget_limit: 100 })) as unknown as typeof fetch;
		const h = await handlers();
		const { ctx, statuses } = context();
		h.agent_settled({}, ctx);
		await settle(statuses, [], "footer status");
		expect(statuses).toEqual(["🪙 BobCoins: 80% remaining"]);
	});

	test("every handler is inert without a dialog-capable UI", async () => {
		const requests = countingFetch({ usage: 98, budget_limit: 100 });
		const h = await handlers();
		const { ctx, statuses, confirms } = context({ hasUI: false });
		h.session_start({ reason: "startup" }, ctx);
		h.agent_settled({}, ctx);
		h.after_provider_response({ status: 402, headers: {} }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(requests).toHaveLength(0);
		expect(statuses).toHaveLength(0);
		expect(confirms).toHaveLength(0);
	});

	test("an API key skips the profile lookup entirely", async () => {
		const requests = countingFetch({ usage: 98, budget_limit: 100 });
		const h = await handlers();
		const { ctx, statuses } = context();
		ctx.modelRegistry.getApiKeyForProvider = async () => "opaque-api-key";
		h.session_start({ reason: "startup" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(requests).toHaveLength(0);
		expect(statuses).toHaveLength(0);
	});

	test("a failing dialog leaves the footer intact and is not retried", async () => {
		globalThis.fetch = (async () => profile({ usage: 98, budget_limit: 100 })) as unknown as typeof fetch;
		const h = await handlers();
		const { ctx, confirms } = context();
		ctx.ui.confirm = async (title: string, message: string, options?: unknown) => {
			confirms.push({ title, message, options });
			throw new Error("dialog closed");
		};
		h.session_start({ reason: "startup" }, ctx);
		await settle([], confirms, "prompt attempt");
		h.agent_settled({}, ctx);
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(confirms).toHaveLength(1);
	});

	test("a failed profile lookup leaves no footer and does not throw", async () => {
		globalThis.fetch = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
		const h = await handlers();
		const { ctx, statuses, confirms } = context();
		h.session_start({ reason: "startup" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(statuses).toHaveLength(0);
		expect(confirms).toHaveLength(0);
	});

	test("overlapping 402 and turn-end refreshes prompt only once", async () => {
		let resolveFetch: (() => void) | undefined;
		globalThis.fetch = (async () => {
			await new Promise<void>((resolve) => {
				resolveFetch = resolve;
			});
			return profile({ usage: 98, budget_limit: 100 });
		}) as unknown as typeof fetch;
		const h = await handlers();
		const { ctx, confirms } = context();
		h.after_provider_response({ status: 402, headers: {} }, ctx);
		h.agent_settled({}, ctx);
		await new Promise((resolve) => setTimeout(resolve, 10));
		resolveFetch?.();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(confirms).toHaveLength(1);
	});
});

describe("browser launch", () => {
	test("builds a shell-free argv for each desktop platform", () => {
		expect(browserCommand("https://bob.ibm.com", "darwin")).toEqual(["open", ["https://bob.ibm.com"]]);
		expect(browserCommand("https://bob.ibm.com", "win32")).toEqual([
			"rundll32",
			["url.dll,FileProtocolHandler", "https://bob.ibm.com"],
		]);
		expect(browserCommand("https://bob.ibm.com", "linux")).toEqual(["xdg-open", ["https://bob.ibm.com"]]);
	});
});

describe("budget arithmetic", () => {
	// Guards the float epsilon: 0.55 / 1 * 100 is 55.00000000000001, so the naive
	// floor(100 - x) reports 44% where the true remainder is 45%.
	test("a fractional usage that lands on an exact percentage is not floored down", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					instances: [{ instance_id: "i", instance_status: "active", teams: [{ id: "t", usage: 0.55, budget_limit: 1 }] }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		expect((await fetchBobBudget("test-token"))?.percentage).toBe(45);
	});

	test("an over-budget account reports the exact negative remainder", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					instances: [{ instance_id: "i", instance_status: "active", teams: [{ id: "t", usage: 110, budget_limit: 100 }] }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;
		expect((await fetchBobBudget("test-token"))?.percentage).toBe(-10);
	});
});

describe("session teardown", () => {
	const jwt = `header.${Buffer.from(JSON.stringify({ exp: 2_000_000_000 })).toString("base64url")}.signature`;

	test("a lookup that outlives its session writes nothing into the next one", async () => {
		// pi hands out a context whose accessors throw once the session is replaced.
		const statuses: string[] = [];
		let torn = false;
		const ctx = {
			hasUI: true,
			mode: "tui",
			model: { provider: "ibm-bob" },
			get ui() {
				if (torn) throw new Error("extension context is no longer active");
				return {
					setStatus: (_key: string, text: string | undefined) => statuses.push(text ?? ""),
					confirm: async () => {
						throw new Error("must not prompt a dead session");
					},
				};
			},
			modelRegistry: { getApiKeyForProvider: async () => jwt },
		};

		globalThis.fetch = (async () => {
			// The user switches sessions while the profile request is in flight.
			torn = true;
			return new Response(
				JSON.stringify({ instances: [{ instance_id: "i", instance_status: "active", teams: [{ id: "t", usage: 98, budget_limit: 100 }] }] }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		const captured = captureProviderRegistration();
		await bobProvider(captured.pi);
		captured.handlers.session_start({ reason: "startup" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(statuses).toHaveLength(0);
	});
});
