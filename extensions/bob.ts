import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
	Api,
	AssistantMessageEventStream,
	Context,
	Model,
	OAuthCredentials,
	OAuthLoginCallbacks,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi, openAICompletionsApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

type CompatibleApi = "openai-completions" | "openai-responses" | "anthropic-messages";
type InputType = "text" | "image";
type MaxTokensField = "max_tokens" | "max_completion_tokens";

interface BobModelConfig {
	id: string;
	name: string;
	reasoning: boolean;
	input: InputType[];
	contextWindow: number;
	maxTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
	};
	compat?: Record<string, unknown>;
}

export interface BobDiscoveredModel {
	id: string;
	backend: string;
	reasoning: boolean;
	supportsVision: boolean;
	contextWindow?: number;
	maxTokens?: number;
	cost: BobModelConfig["cost"];
}

interface BobRoutingPair {
	instanceId: string;
	teamId?: string;
}

interface BobBudget {
	/** Percentage of monthly allowance remaining; negative when over budget. */
	percentage: number;
	/** Raw usage in Bobcoins. */
	usage: number;
	/** Monthly budget limit in Bobcoins, or undefined when unlimited. */
	budgetLimit: number | undefined;
}

interface BobOAuthCredentials extends OAuthCredentials {
	bobModelCatalog?: BobDiscoveredModel[];
	bobRoutingPair?: BobRoutingPair;
}

interface BobShellSettings {
	ibm?: {
		instanceId?: string;
		teamId?: string;
	};
}

interface BobTokenResponse {
	token: string;
	refresh_token?: string;
	expires_in?: number;
	expires_at?: number;
}

interface CallbackServer {
	callbackUri: string;
	code: Promise<string>;
	close(): void;
}

const PROVIDER_ID = "ibm-bob";
const BOB_API = "ibm-bob-compatible" as Api;
const DEFAULT_BOB_ORIGIN = "https://api.us-east.bob.ibm.com";
const DEFAULT_BASE_URL = `${DEFAULT_BOB_ORIGIN}/inference/v1`;
const DEFAULT_WEB_LOGIN_URL = "https://bob.ibm.com/login";
const DEFAULT_MODELS = ["premium"];
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 8192;
const DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS = 5000;
const DEFAULT_PROFILE_FETCH_TIMEOUT_MS = 5000;
const BOB_FEEDBACK_URL = "https://bob.ibm.com";
/** Matches Bob IDE's red-badge threshold: show warning when < 3% remaining. */
const BUDGET_WARN_THRESHOLD = 3;
const DEFAULT_TOKEN_REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_CATALOG_ENTRIES = 500;
const MAX_CATALOG_LABEL_LENGTH = 512;
const CATALOG_CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;
const CATALOG_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;
const SUPPORTED_APIS = new Set<CompatibleApi>(["openai-completions", "openai-responses", "anthropic-messages"]);

// Open a URL in the default browser without a shell, so the URL stays inert argv no
// matter what it contains. Matches how pi itself launches a browser.
function openInBrowser(url: string): void {
	const [command, args]: [string, string[]] =
		process.platform === "darwin"
			? ["open", [url]]
			: process.platform === "win32"
				? ["rundll32", ["url.dll,FileProtocolHandler", url]]
				: ["xdg-open", [url]];
	spawn(command, args, { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
}

// Bob bills a flat Bobcoin rate per route: credits == rate * (prompt + completion)
// tokens / 1e6, with no discount for cache reads or writes (measured 2026-10-11 on
// bobshell@2.0.6, exact to 4dp from 254 to 9,780 input tokens). Bobcoins are IBM's
// consumption meter at $0.50 each, and the catalog reports per-token prices of 0 for
// every route, so this table is the only price source pi can use.
// shortcut: IBM can reprice without a CLI release; re-measure if the footer looks wrong.
const BOBCOIN_USD = 0.5;
const DEFAULT_CREDITS_PER_MILLION = 2;
const CREDITS_PER_MILLION: Record<string, number> = {
	premium: 2,
	"premium-ide": 2,
	"premium-shell": 2,
	"wxO-model": 2,
	background: 2,
	security: 2,
	fast: 5 / 6,
	explorer: 5 / 6,
	"gpt-oss-20b": 0,
	"openai/gpt-oss-20b": 0,
};

function env(name: string): string | undefined {	const value = process.env[name]?.trim();
	return value ? value : undefined;
}

function envInt(name: string, fallback: number): number {
	return envOptionalInt(name) ?? fallback;
}

function envOptionalInt(name: string): number | undefined {
	const value = env(name);
	if (!value) return undefined;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function envOptionalFloat(name: string): number | undefined {
	const value = env(name);
	if (!value) return undefined;
	// Number() rejects trailing junk that parseFloat would accept ("4abc", "0x10").
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function envBool(name: string, fallback: boolean): boolean {
	const value = env(name);
	if (!value) return fallback;
	if (["1", "true", "yes", "y", "on"].includes(value.toLowerCase())) return true;
	if (["0", "false", "no", "n", "off"].includes(value.toLowerCase())) return false;
	return fallback;
}

function envOptionalBool(name: string): boolean | undefined {
	const value = env(name);
	if (!value) return undefined;
	if (["1", "true", "yes", "y", "on"].includes(value.toLowerCase())) return true;
	if (["0", "false", "no", "n", "off"].includes(value.toLowerCase())) return false;
	return undefined;
}

function envCsv(name: string, fallback: string[] = []): string[] {
	const value = env(name);
	if (!value) return fallback;
	return value
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
}

function readBobShellSettings(): BobShellSettings | undefined {
	if (!envBool("IBM_BOB_READ_BOBSHELL_SETTINGS", true)) return undefined;

	try {
		const raw = readFileSync(join(homedir(), ".bob", "settings.json"), "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;

		const ibm = (parsed as BobShellSettings).ibm;
		return {
			ibm: {
				instanceId: typeof ibm?.instanceId === "string" ? ibm.instanceId : undefined,
				teamId: typeof ibm?.teamId === "string" ? ibm.teamId : undefined,
			},
		};
	} catch {
		return undefined;
	}
}

function providerBaseUrl(): string {
	return env("IBM_BOB_BASE_URL") ?? DEFAULT_BASE_URL;
}

function providerRequestBaseUrl(api: CompatibleApi): string {
	const baseUrl = providerBaseUrl().replace(/\/+$/, "");
	return api === "anthropic-messages" ? baseUrl.replace(/\/inference\/v1$/, "/inference") : baseUrl;
}

function configuredApiKey(): { envName: "IBM_BOB_API_KEY" | "IBM_BOB_KEY"; value: string } | undefined {
	const primary = env("IBM_BOB_API_KEY");
	if (primary) return { envName: "IBM_BOB_API_KEY", value: primary };
	const alias = env("IBM_BOB_KEY");
	return alias ? { envName: "IBM_BOB_KEY", value: alias } : undefined;
}

function providerApiKeyReference(): string | undefined {
	const apiKey = configuredApiKey();
	// Only advertise when resolvable at launch: an unresolvable $VAR reference makes
	// pi's /model catalog refresh throw for a logged-out provider ("Could not refresh
	// ibm-bob; showing cached models"). Process env is fixed after launch, so this
	// loses nothing.
	return apiKey ? `$${apiKey.envName}` : undefined;
}

function apiKeyAuthScheme(): string {
	return env("IBM_BOB_AUTH_SCHEME") ?? "Apikey";
}

function bobOrigin(): string {
	const explicit = env("IBM_BOB_AUTH_BASE_URL");
	if (explicit) return explicit.replace(/\/$/, "");
	try {
		return new URL(providerBaseUrl()).origin;
	} catch {
		return DEFAULT_BOB_ORIGIN;
	}
}

function bobWebLoginUrl(): string {
	if (env("IBM_BOB_WEB_LOGIN_URL")) return env("IBM_BOB_WEB_LOGIN_URL")!;
	try {
		const host = new URL(bobOrigin()).host;
		if (host === "api.dev.bob.ibm.com") return "https://public-dev.bob.ibm.com/login";
		if (host === "api.qa-test.bob.ibm.com") return "https://qa.bob.ibm.com/login";
		return DEFAULT_WEB_LOGIN_URL;
	} catch {
		return DEFAULT_WEB_LOGIN_URL;
	}
}

function parseApi(): CompatibleApi {
	const requested = env("IBM_BOB_API") ?? "openai-completions";
	if (SUPPORTED_APIS.has(requested as CompatibleApi)) return requested as CompatibleApi;
	console.warn(
		`pi-bob: unsupported IBM_BOB_API=${JSON.stringify(requested)}; falling back to openai-completions.`,
	);
	return "openai-completions";
}

function parseInputTypes(): InputType[] {
	const values = envCsv("IBM_BOB_INPUT", ["text"]);
	const input = values.filter((value): value is InputType => value === "text" || value === "image");
	return input.length > 0 ? [...new Set(input)] : ["text"];
}

function parseJsonHeaders(): Record<string, string> | undefined {
	const json = env("IBM_BOB_HEADERS_JSON");
	if (!json) return undefined;

	try {
		const parsed = JSON.parse(json) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			console.warn("pi-bob: IBM_BOB_HEADERS_JSON must be a JSON object; ignoring it.");
			return undefined;
		}

		const headers: Record<string, string> = {};
		for (const [key, value] of Object.entries(parsed)) {
			if (typeof value === "string") headers[key] = value;
			else console.warn(`pi-bob: header ${JSON.stringify(key)} is not a string; ignoring it.`);
		}

		return Object.keys(headers).length > 0 ? headers : undefined;
	} catch (error) {
		console.warn(
			`pi-bob: failed to parse IBM_BOB_HEADERS_JSON; ignoring it. ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return undefined;
	}
}

// Resolve routing pair from env and legacy settings only (no credentials available at load time).
function staticRoutingPair(settings?: BobShellSettings): Partial<BobRoutingPair> {
	return {
		instanceId: env("IBM_BOB_INSTANCE_ID") ?? settings?.ibm?.instanceId,
		teamId: env("IBM_BOB_TEAM_ID") ?? settings?.ibm?.teamId,
	};
}

// Merge routing sources: env/legacy win; fall through to the profile-discovered pair.
function resolveRoutingPair(
	settings: BobShellSettings | undefined,
	discovered: BobRoutingPair | undefined,
): BobRoutingPair | undefined {
	const envInstanceId = env("IBM_BOB_INSTANCE_ID") ?? settings?.ibm?.instanceId;
	const envTeamId = env("IBM_BOB_TEAM_ID") ?? settings?.ibm?.teamId;
	const instanceId = envInstanceId ?? discovered?.instanceId;
	if (!instanceId) return undefined;
	return { instanceId, teamId: envTeamId ?? discovered?.teamId };
}

function buildHeaders(settings?: BobShellSettings): Record<string, string> | undefined {
	const headers: Record<string, string> = {
		"User-Agent": env("IBM_BOB_USER_AGENT") ?? "pi-bob/0.2.2",
	};

	const { instanceId, teamId } = staticRoutingPair(settings);
	if (instanceId) headers["x-instance-id"] = instanceId;
	if (teamId) headers["x-team-id"] = teamId;

	const jsonHeaders = parseJsonHeaders();
	if (jsonHeaders) Object.assign(headers, jsonHeaders);

	return Object.keys(headers).length > 0 ? headers : undefined;
}

function modelName(id: string): string {
	const known: Record<string, string> = {
		premium: "IBM Bob Premium",
		pro: "IBM Bob Pro",
		flash: "IBM Bob Flash",
		"flash-lite": "IBM Bob Flash Lite",
		"bob-3-pro-preview": "IBM Bob 3 Pro Preview",
	};
	if (known[id]) return known[id];

	return id
		.split(/[/:._-]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

function parseReasoningModels(): Set<string> {
	return new Set(envCsv("IBM_BOB_REASONING_MODELS"));
}

function buildOpenAiCompat(api: CompatibleApi): Record<string, unknown> | undefined {
	if (api === "anthropic-messages") return undefined;

	const compat: Record<string, unknown> = {
		supportsDeveloperRole: envBool("IBM_BOB_SUPPORTS_DEVELOPER_ROLE", false),
		supportsReasoningEffort: envBool("IBM_BOB_SUPPORTS_REASONING_EFFORT", false),
		supportsUsageInStreaming: envBool("IBM_BOB_SUPPORTS_USAGE_IN_STREAMING", true),
		supportsStrictMode: envBool("IBM_BOB_SUPPORTS_STRICT_MODE", false),
		// pi-ai auto-detect defaults these to true for unknown endpoints; Bob's
		// strict validator rejects `store` and `prompt_cache_key` with a bare 422.
		supportsStore: false,
		supportsLongCacheRetention: false,
	};

	const maxTokensField = env("IBM_BOB_MAX_TOKENS_FIELD") as MaxTokensField | undefined;
	if (maxTokensField === "max_tokens" || maxTokensField === "max_completion_tokens") {
		compat.maxTokensField = maxTokensField;
	} else {
		compat.maxTokensField = api === "openai-completions" ? "max_tokens" : "max_completion_tokens";
	}

	return compat;
}

function buildAnthropicCompat(api: CompatibleApi): Record<string, unknown> | undefined {
	if (api !== "anthropic-messages") return undefined;

	return {
		supportsEagerToolInputStreaming: envBool("IBM_BOB_SUPPORTS_EAGER_TOOL_INPUT_STREAMING", false),
		supportsLongCacheRetention: envBool("IBM_BOB_SUPPORTS_LONG_CACHE_RETENTION", true),
		supportsCacheControlOnTools: envBool("IBM_BOB_SUPPORTS_CACHE_CONTROL_ON_TOOLS", true),
		forceAdaptiveThinking: envBool("IBM_BOB_FORCE_ADAPTIVE_THINKING", false),
		allowEmptySignature: envBool("IBM_BOB_ALLOW_EMPTY_SIGNATURE", false),
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function perMillionCost(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
	const scaled = value * 1_000_000;
	return Number.isFinite(scaled) ? scaled : 0;
}

function safeCatalogLabel(value: unknown): string {
	if (typeof value !== "string") return "";
	const label = value.trim();
	return label && label.length <= MAX_CATALOG_LABEL_LENGTH && !CATALOG_CONTROL_CHARACTER.test(label) ? label : "";
}

export function parseBobModelCatalog(payload: unknown): BobDiscoveredModel[] {
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		throw new Error("IBM Bob model-info response did not contain a data array.");
	}
	if (payload.data.length > MAX_CATALOG_ENTRIES) {
		throw new Error(`IBM Bob model-info response exceeded ${MAX_CATALOG_ENTRIES} entries.`);
	}

	const models: BobDiscoveredModel[] = [];
	const seen = new Set<string>();
	let structurallyValidEntries = 0;
	for (const entry of payload.data) {
		if (!isRecord(entry) || !isRecord(entry.model_info)) continue;
		const id = safeCatalogLabel(entry.model_name);
		if (!id) continue;
		// bobshell 2.x model/info entries dropped litellm_params; fall back to the
		// route name itself so discovery still works against 2.x payloads.
		const backend = safeCatalogLabel((entry.litellm_params as Record<string, unknown> | undefined)?.model) || id;
		const exposed = entry.model_info.exposed;
		if (exposed !== undefined && typeof exposed !== "boolean") continue;
		structurallyValidEntries++;

		const visible = exposed === undefined || exposed === true;
		if (!visible || seen.has(id)) continue;

		seen.add(id);
		models.push({
			id,
			backend,
			reasoning:
				entry.model_info.supports_reasoning === true ||
				entry.model_info.supports_reasoning_effort === true ||
				entry.model_info.supports_thinking === true,
			supportsVision: entry.model_info.supports_vision === true,
			contextWindow: positiveNumber(entry.model_info.max_input_tokens),
			// bobshell 2.x: max_tokens is no longer the enforced output cap
			// (verified 2026-08-31: premium accepts max_tokens=50000; its
			// max_output_tokens=64000 is the real limit). 1.x payloads have no
			// max_output_tokens and keep the old max_tokens behavior.
			maxTokens:
				positiveNumber(entry.model_info.max_output_tokens) ?? positiveNumber(entry.model_info.max_tokens),
			cost: {
				input: perMillionCost(entry.model_info.input_cost_per_token),
				output: perMillionCost(entry.model_info.output_cost_per_token),
				cacheRead: perMillionCost(entry.model_info.cache_read_input_token_cost),
				cacheWrite: perMillionCost(entry.model_info.cache_creation_input_token_cost),
			},
		});
	}

	if (structurallyValidEntries === 0) {
		throw new Error("IBM Bob model-info response contained no structurally valid model entries.");
	}
	if (models.length === 0) {
		throw new Error("IBM Bob model-info response contained no visible models.");
	}
	return models;
}

function sanitizeCachedCatalog(value: unknown): BobDiscoveredModel[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const models: BobDiscoveredModel[] = [];
	const seen = new Set<string>();
	for (const entry of value) {
		if (!isRecord(entry) || !isRecord(entry.cost)) continue;
		const id = safeCatalogLabel(entry.id);
		const backend = safeCatalogLabel(entry.backend);
		if (!id || !backend || seen.has(id)) continue;
		seen.add(id);
		models.push({
			id,
			backend,
			reasoning: entry.reasoning === true,
			supportsVision: entry.supportsVision === true,
			contextWindow: positiveNumber(entry.contextWindow),
			maxTokens: positiveNumber(entry.maxTokens),
			cost: {
				input: positiveNumber(entry.cost.input) ?? 0,
				output: positiveNumber(entry.cost.output) ?? 0,
				cacheRead: positiveNumber(entry.cost.cacheRead) ?? 0,
				cacheWrite: positiveNumber(entry.cost.cacheWrite) ?? 0,
			},
		});
	}
	return models.length > 0 ? models : undefined;
}

function cachedCatalog(credentials: OAuthCredentials | undefined): BobDiscoveredModel[] | undefined {
	return sanitizeCachedCatalog((credentials as BobOAuthCredentials | undefined)?.bobModelCatalog);
}

function sanitizeCachedRoutingPair(value: unknown): BobRoutingPair | undefined {
	if (!isRecord(value)) return undefined;
	const instanceId = safeCatalogLabel(value.instanceId);
	if (!instanceId) return undefined;
	const teamId = safeCatalogLabel(value.teamId);
	return { instanceId, ...(teamId ? { teamId } : {}) };
}

function cachedRoutingPair(credentials: OAuthCredentials | undefined): BobRoutingPair | undefined {
	return sanitizeCachedRoutingPair((credentials as BobOAuthCredentials | undefined)?.bobRoutingPair);
}

// Bob's catalog prices every route at 0, so the Bobcoin rate table supplies the cost
// pi shows. Any bucket IBM does populate wins over the table.
function bobCost(
	id: string,
	catalogCost: BobModelConfig["cost"],
	creditsOverride: number | undefined,
): BobModelConfig["cost"] {
	const credits = creditsOverride ?? CREDITS_PER_MILLION[id] ?? DEFAULT_CREDITS_PER_MILLION;
	const usdPerMillion = credits * BOBCOIN_USD;
	// Bob charges cache reads and writes at the same flat rate as fresh input.
	return {
		input: catalogCost.input || usdPerMillion,
		output: catalogCost.output || usdPerMillion,
		cacheRead: catalogCost.cacheRead || usdPerMillion,
		cacheWrite: catalogCost.cacheWrite || usdPerMillion,
	};
}

export function buildModels(api: CompatibleApi, discovered?: BobDiscoveredModel[]): BobModelConfig[] {
	const reasoningModels = parseReasoningModels();
	const reasoningOverride = envOptionalBool("IBM_BOB_REASONING");
	const inputOverride = env("IBM_BOB_INPUT") ? parseInputTypes() : undefined;
	const contextOverride = envOptionalInt("IBM_BOB_CONTEXT_WINDOW");
	const maxTokensOverride = envOptionalInt("IBM_BOB_MAX_TOKENS");
	const creditsOverride = envOptionalFloat("IBM_BOB_CREDITS_PER_MILLION");
	const compat = buildOpenAiCompat(api) ?? buildAnthropicCompat(api);

	if (discovered && discovered.length > 0) {
		return discovered.map((model) => ({
			id: model.id,
			name: model.backend === model.id ? modelName(model.id) : `${modelName(model.id)} — ${model.backend}`,
			reasoning:
				reasoningOverride === true ||
				reasoningModels.has(model.id) ||
				(reasoningOverride === undefined && model.reasoning),
			input: inputOverride ?? (model.supportsVision ? ["text", "image"] : ["text"]),
			contextWindow: contextOverride ?? model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
			maxTokens: maxTokensOverride ?? model.maxTokens ?? DEFAULT_MAX_TOKENS,
			cost: bobCost(model.id, model.cost, creditsOverride),
			...(compat ? { compat } : {}),
		}));
	}

	const configuredIds = envCsv("IBM_BOB_MODELS", DEFAULT_MODELS);
	const ids = configuredIds.length > 0 ? configuredIds : DEFAULT_MODELS;
	const input = inputOverride ?? parseInputTypes();
	const contextWindow = contextOverride ?? DEFAULT_CONTEXT_WINDOW;
	const maxTokens = maxTokensOverride ?? DEFAULT_MAX_TOKENS;
	return ids.map((id) => ({
		id,
		name: modelName(id),
		reasoning: reasoningOverride === true || reasoningModels.has(id),
		input,
		contextWindow,
		maxTokens,
		cost: bobCost(id, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, creditsOverride),
		...(compat ? { compat } : {}),
	}));
}

async function readBoundedResponseBody(response: Response): Promise<string> {
	const declaredLength = Number(response.headers.get("content-length"));
	if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
		throw new Error(`IBM Bob response exceeded ${MAX_RESPONSE_BYTES} bytes.`);
	}
	if (!response.body) return "";

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let bytesRead = 0;
	let body = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			bytesRead += value.byteLength;
			if (bytesRead > MAX_RESPONSE_BYTES) {
				await reader.cancel();
				throw new Error(`IBM Bob response exceeded ${MAX_RESPONSE_BYTES} bytes.`);
			}
			body += decoder.decode(value, { stream: true });
		}
		return body + decoder.decode();
	} finally {
		reader.releaseLock();
	}
}

async function readJsonResponse(response: Response): Promise<unknown> {
	const body = await readBoundedResponseBody(response);
	return JSON.parse(body);
}

function truncateHttpBody(body: string): string {
	const trimmed = body.trim();
	const truncated = trimmed.length > 512 ? `${trimmed.slice(0, 512)}…` : trimmed;
	return truncated.replace(CATALOG_CONTROL_CHARACTERS, (character) =>
		`\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

async function fetchBobModelCatalog(
	accessToken: string,
	authScheme: string,
	settings?: BobShellSettings,
): Promise<BobDiscoveredModel[]> {
	const startedAt = Date.now();
	const controller = new AbortController();
	const timeoutMs = envInt("IBM_BOB_MODEL_DISCOVERY_TIMEOUT_MS", DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS);
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	const headers: Record<string, string> = {
		Accept: "application/json",
		Authorization: `${authScheme} ${accessToken}`,
		"User-Agent": env("IBM_BOB_USER_AGENT") ?? "pi-bob/0.2.2",
	};
	const instanceId =
		env("IBM_BOB_INSTANCE_ID") ?? settings?.ibm?.instanceId ?? readInstanceFromJwt(accessToken);
	const teamId = env("IBM_BOB_TEAM_ID") ?? settings?.ibm?.teamId;
	if (instanceId) headers["x-instance-id"] = instanceId;
	if (teamId) headers["x-team-id"] = teamId;
	bobLog(
		`model discovery → ${providerBaseUrl().replace(/\/+$/, "")}/model/info (instance=${instanceId ?? "none"}, timeout=${timeoutMs}ms)`,
	);

	try {
		const response = await fetch(`${providerBaseUrl().replace(/\/+$/, "")}/model/info`, {
			method: "GET",
			headers,
			signal: controller.signal,
		});
		if (!response.ok) {
			throw new Error(
				`IBM Bob model discovery failed: ${response.status} ${truncateHttpBody(await readBoundedResponseBody(response))}`.trim(),
			);
		}
		const catalog = parseBobModelCatalog(await readJsonResponse(response));
		bobLog(`model discovery ok: ${catalog.length} models in ${Date.now() - startedAt}ms`);
		return catalog;
	} catch (error) {
		if (controller.signal.aborted) {
			throw new Error(`IBM Bob model discovery timed out after ${timeoutMs}ms.`);
		}
		bobLog(
			`model discovery failed in ${Date.now() - startedAt}ms: ${error instanceof Error ? error.message : String(error)}`,
		);
		throw error;
	} finally {
		clearTimeout(timeout);
	}
}

// Fetch instance_id + team_id from /admin/v1/profile (Bearer only; no routing headers needed).
// Called when neither env vars nor ~/.bob/settings.json supply the pair — i.e. fresh Bob 2.x installs.
export async function fetchBobRoutingPair(accessToken: string): Promise<BobRoutingPair | undefined> {
	const controller = new AbortController();
	const timeoutMs = envInt("IBM_BOB_MODEL_DISCOVERY_TIMEOUT_MS", DEFAULT_PROFILE_FETCH_TIMEOUT_MS);
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	bobLog(`profile fetch → ${bobOrigin()}/admin/v1/profile (timeout=${timeoutMs}ms)`);
	try {
		const response = await fetch(`${bobOrigin()}/admin/v1/profile`, {
			method: "GET",
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${accessToken}`,
				"User-Agent": env("IBM_BOB_USER_AGENT") ?? "pi-bob/0.2.2",
			},
			signal: controller.signal,
		});
		if (!response.ok) {
			console.warn(`pi-bob: profile fetch failed (${response.status}); routing headers unavailable. Set IBM_BOB_INSTANCE_ID and IBM_BOB_TEAM_ID to skip this.`);
			return undefined;
		}
		const body = await readJsonResponse(response);
		if (!isRecord(body) || !Array.isArray(body.instances)) {
			bobLog("profile fetch: unexpected response shape");
			return undefined;
		}
		for (const inst of body.instances) {
			if (!isRecord(inst)) continue;
			// Skip suspended instances.
			if (typeof inst.instance_status === "string" && inst.instance_status !== "active") continue;
			const instanceId = safeCatalogLabel(inst.instance_id);
			if (!instanceId) continue;
			let teamId: string | undefined;
			if (Array.isArray(inst.teams) && inst.teams.length > 0) {
				teamId = safeCatalogLabel((inst.teams[0] as Record<string, unknown>)?.id);
			}
			const pair: BobRoutingPair = { instanceId, ...(teamId ? { teamId } : {}) };
			bobLog(`profile fetch ok: instance=${instanceId}, team=${teamId ?? "none"}`);
			if (!teamId) console.warn("pi-bob: profile returned no team for the active instance; requests may 402.");
			return pair;
		}
		console.warn("pi-bob: profile fetch found no active instance; routing headers unavailable. Set IBM_BOB_INSTANCE_ID and IBM_BOB_TEAM_ID to skip this.");
		return undefined;
	} catch (error) {
		const reason = controller.signal.aborted
			? `timed out after ${timeoutMs}ms`
			: (error instanceof Error ? error.message : String(error));
		console.warn(`pi-bob: profile fetch failed (${reason}); routing headers unavailable. Set IBM_BOB_INSTANCE_ID and IBM_BOB_TEAM_ID to skip this.`);
		return undefined;
	} finally {
		clearTimeout(timeout);
	}
}

// Fetch budget from /admin/v1/profile for the given routing pair. Separate round-trip
// from the routing-pair lookup, but the same endpoint and response shape.
export async function fetchBobBudget(
	accessToken: string,
	routingPair?: BobRoutingPair,
): Promise<BobBudget | undefined> {
	const controller = new AbortController();
	const timeoutMs = envInt("IBM_BOB_PROFILE_FETCH_TIMEOUT_MS", DEFAULT_PROFILE_FETCH_TIMEOUT_MS);
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	bobLog(`budget fetch → ${bobOrigin()}/admin/v1/profile (timeout=${timeoutMs}ms)`);
	try {
		const response = await fetch(`${bobOrigin()}/admin/v1/profile`, {
			method: "GET",
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${accessToken}`,
				"User-Agent": env("IBM_BOB_USER_AGENT") ?? "pi-bob/0.2.2",
			},
			signal: controller.signal,
		});
		if (!response.ok) {
			bobLog(`budget fetch: profile returned ${response.status}`);
			return undefined;
		}
		const body = await readJsonResponse(response);
		if (!isRecord(body) || !Array.isArray(body.instances)) return undefined;

		for (const inst of body.instances) {
			if (!isRecord(inst)) continue;
			if (typeof inst.instance_status === "string" && inst.instance_status !== "active") continue;
			const instanceId = safeCatalogLabel(inst.instance_id);
			if (!instanceId) continue;
			// When a routing pair is known, match the specific instance; otherwise take the first active one.
			if (routingPair && routingPair.instanceId !== instanceId) continue;

			if (!Array.isArray(inst.teams) || inst.teams.length === 0) continue;
			const team = routingPair?.teamId
				? (inst.teams as Record<string, unknown>[]).find(
						(t) => isRecord(t) && safeCatalogLabel(t.id) === routingPair.teamId,
				  )
				: (inst.teams[0] as Record<string, unknown>);

			if (!isRecord(team)) continue;
			const usage = typeof team.usage === "number" ? team.usage : undefined;
			if (usage === undefined) continue;
			const budgetLimit = typeof team.budget_limit === "number" && team.budget_limit > 0
				? team.budget_limit
				: undefined;
			// The epsilon stops a float artefact (0.55/1 * 100 = 55.00000000000001) from
			// flooring an exact 45% down to 44%.
			const percentage = budgetLimit ? Math.floor(((budgetLimit - usage) / budgetLimit) * 100 + 1e-9) : 100;
			bobLog(`budget fetch ok: usage=${usage}, limit=${budgetLimit ?? "unlimited"}, pct=${percentage}%`);
			return { percentage, usage, budgetLimit };
		}
		bobLog("budget fetch: no matching active instance/team found");
		return undefined;
	} catch (error) {
		const reason = controller.signal.aborted
			? `timed out after ${timeoutMs}ms`
			: (error instanceof Error ? error.message : String(error));
		bobLog(`budget fetch failed: ${reason}`);
		return undefined;
	} finally {
		clearTimeout(timeout);
	}
}

async function attachBobCredentials(
	credentials: OAuthCredentials,
	previous?: OAuthCredentials,
): Promise<BobOAuthCredentials> {
	const settings = readBobShellSettings();

	// Fetch routing pair when env/settings don't supply both instance and team.
	// Runs independently of model discovery so API-key flows stay unaffected.
	let routingPair: BobRoutingPair | undefined = cachedRoutingPair(previous);
	const needsRoutingDiscovery = !(env("IBM_BOB_INSTANCE_ID") ?? settings?.ibm?.instanceId)
		|| !(env("IBM_BOB_TEAM_ID") ?? settings?.ibm?.teamId);
	if (needsRoutingDiscovery) {
		// Try live fetch first; fall back to previous cached pair on failure.
		const freshPair = await fetchBobRoutingPair(credentials.access);
		if (freshPair) routingPair = freshPair;
	}

	if (!envBool("IBM_BOB_DISCOVER_MODELS", true)) {
		const previousCatalog = cachedCatalog(previous);
		return {
			...credentials,
			...(previousCatalog ? { bobModelCatalog: previousCatalog } : {}),
			...(routingPair ? { bobRoutingPair: routingPair } : {}),
		};
	}

	try {
		const catalog = await fetchBobModelCatalog(credentials.access, "Bearer", settings);
		return { ...credentials, bobModelCatalog: catalog, ...(routingPair ? { bobRoutingPair: routingPair } : {}) };
	} catch (error) {
		const previousCatalog = cachedCatalog(previous);
		console.warn(
			`pi-bob: ${error instanceof Error ? error.message : String(error)} Using ${
				previousCatalog ? "the previously cached catalog" : "configured fallback models"
			}.`,
		);
		return {
			...credentials,
			...(previousCatalog ? { bobModelCatalog: previousCatalog } : {}),
			...(routingPair ? { bobRoutingPair: routingPair } : {}),
		};
	}
}

function jwtPayload(accessToken: string): Record<string, unknown> | undefined {
	try {
		const parts = accessToken.split(".");
		if (parts.length !== 3 || !parts[1]) return undefined;
		const json = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
		const parsed = JSON.parse(json) as unknown;
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function jwtExpiry(accessToken: string): number | undefined {
	const exp = jwtPayload(accessToken)?.exp;
	return typeof exp === "number" ? exp * 1000 - 5 * 60 * 1000 : undefined;
}

function readInstanceFromJwt(accessToken: string | undefined): string | undefined {
	if (!accessToken) return undefined;
	const instances = jwtPayload(accessToken)?.instances;
	if (!Array.isArray(instances) || instances.length === 0) return undefined;
	for (const entry of instances) {
		if (isRecord(entry) && typeof entry.id === "string" && entry.id) return entry.id;
	}
	return undefined;
}

function bobLog(message: string): void {
	if (!envBool("IBM_BOB_DEBUG", false)) return;
	console.warn(`[pi-bob] ${new Date().toISOString()} ${message}`);
}

export function applyBobAuthHeaders(
	headers: Record<string, string | null | undefined>,
	resolvedCredential?: string,
): void {
	let token = resolvedCredential;
	if (!token) {
		for (const [name, value] of Object.entries(headers)) {
			if (typeof value !== "string") continue;
			const lowerName = name.toLowerCase();
			if (lowerName === "authorization") {
				const match = value.match(/^\s*(?:Bearer|Apikey)\s+(.+)\s*$/iu);
				if (match?.[1]) token = match[1];
			} else if (lowerName === "x-api-key" && value.trim()) {
				token ??= value.trim();
			}
		}
	}
	if (!token) return;

	for (const name of Object.keys(headers)) {
		const lowerName = name.toLowerCase();
		if (lowerName === "authorization" || lowerName === "x-api-key") headers[name] = null;
	}
	const scheme = jwtPayload(token) ? "Bearer" : apiKeyAuthScheme();
	headers.Authorization = `${scheme} ${token}`;
}

function streamBob(
	adapter: CompatibleApi,
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const mutableHeaders: Record<string, string | null | undefined> = { ...options?.headers };
	applyBobAuthHeaders(mutableHeaders, options?.apiKey);
	const headers = Object.fromEntries(
		Object.entries(mutableHeaders).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
	);
	const hasHeaderAuth = Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
	const forwardedOptions: SimpleStreamOptions = { ...options, headers };

	switch (adapter) {
		case "anthropic-messages":
			return anthropicMessagesApi().streamSimple(model as Model<"anthropic-messages">, context, {
				...forwardedOptions,
				apiKey: hasHeaderAuth ? undefined : options?.apiKey,
			});
		case "openai-responses":
			return openAIResponsesApi().streamSimple(model as Model<"openai-responses">, context, {
				...forwardedOptions,
				apiKey: hasHeaderAuth ? "pi-bob-header-auth" : options?.apiKey,
			});
		default:
			return openAICompletionsApi().streamSimple(model as Model<"openai-completions">, context, {
				...forwardedOptions,
				apiKey: hasHeaderAuth ? "pi-bob-header-auth" : options?.apiKey,
			});
	}
}

function credentialsFromTokenResponse(response: BobTokenResponse, previousRefresh?: string): OAuthCredentials {
	if (!response.token) throw new Error("IBM Bob SSO response did not include an access token.");
	return {
		access: response.token,
		refresh: response.refresh_token ?? previousRefresh ?? "",
		expires:
			jwtExpiry(response.token) ??
			(typeof response.expires_at === "number"
				? response.expires_at - 5 * 60 * 1000
				: Date.now() + (response.expires_in ?? 55 * 60) * 1000 - 5 * 60 * 1000),
	};
}

async function choosePort(): Promise<number> {
	const configured = envInt("SSO_PORT", 0) || envInt("IBM_BOB_SSO_PORT", 0);
	if (configured) return configured;

	return new Promise((resolve, reject) => {
		const server = createNetServer();
		server.on("error", reject);
		server.listen(0, () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : undefined;
			server.close(() => (port ? resolve(port) : reject(new Error("Failed to allocate callback port."))));
		});
	});
}

async function startCallbackServer(state: string): Promise<CallbackServer> {
	const port = await choosePort();
	const server = createServer();

	const code = new Promise<string>((resolve, reject) => {
		server.on("request", (req, res) => {
			bobLog(`login: callback request received: ${(req.url ?? "").split("?")[0] || "(no path)"}`);
			if (!req.url?.startsWith("/bob-callback")) {
				res.writeHead(404, { "Content-Type": "text/plain" });
				res.end("Not Found");
				return;
			}

			try {
				const url = new URL(req.url, `http://localhost:${port}`);
				const returnedState = url.searchParams.get("state");
				const authCode = url.searchParams.get("code");
				const error = url.searchParams.get("error");

				if (returnedState !== state) {
					bobLog(`login: callback state mismatch (expected ${state}, got ${returnedState})`);
					res.writeHead(400, { "Content-Type": "text/plain" });
					res.end("Invalid state parameter");
					reject(new Error("Invalid state parameter from IBM Bob SSO callback."));
					return;
				}

				if (error) {
					bobLog(`login: callback auth error: ${error}`);
					res.writeHead(400, { "Content-Type": "text/plain" });
					res.end("Authentication failed");
					reject(new Error(`IBM Bob SSO failed: ${error}`));
					return;
				}

				if (!authCode) {
					bobLog("login: callback missing authorization code");
					res.writeHead(400, { "Content-Type": "text/plain" });
					res.end("Missing authorization code");
					reject(new Error("IBM Bob SSO callback did not include an authorization code."));
					return;
				}

				res.writeHead(200, { "Content-Type": "text/html" });
				res.end(`<!doctype html>
<html><body style="font-family: system-ui; margin: 3rem;">
<h1>IBM Bob authentication successful</h1>
<p>You can close this window and return to Pi.</p>
<script>setTimeout(() => window.close(), 1000);</script>
</body></html>`);
				resolve(authCode);
				setTimeout(() => server.close(), 500);
			} catch (error) {
				reject(error);
			}
		});
		server.on("error", (error) => {
			bobLog(`login: callback server error: ${error instanceof Error ? error.message : String(error)}`);
			reject(error);
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, () => {
			server.off("error", reject);
			resolve();
		});
	});

	return {
		callbackUri: `http://localhost:${port}/bob-callback`,
		code,
		close() {
			server.close();
		},
	};
}

async function postToken(path: "/authn/v1/auth/token" | "/authn/v1/auth/refresh", body: unknown): Promise<BobTokenResponse> {
	const startedAt = Date.now();
	const controller = new AbortController();
	const timeoutMs = envInt("IBM_BOB_TOKEN_REQUEST_TIMEOUT_MS", DEFAULT_TOKEN_REQUEST_TIMEOUT_MS);
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	bobLog(`token request → ${bobOrigin()}${path} (timeout=${timeoutMs}ms)`);
	try {
		const response = await fetch(`${bobOrigin()}${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "User-Agent": env("IBM_BOB_USER_AGENT") ?? "pi-bob/0.2.2" },
			body: JSON.stringify(body),
			signal: controller.signal,
		});

		if (!response.ok) {
			throw new Error(
				`IBM Bob SSO token request failed: ${response.status} ${truncateHttpBody(await readBoundedResponseBody(response))}`,
			);
		}

		bobLog(`token request ok in ${Date.now() - startedAt}ms`);
		return (await readJsonResponse(response)) as BobTokenResponse;
	} catch (error) {
		if (controller.signal.aborted) throw new Error(`IBM Bob SSO token request timed out after ${timeoutMs}ms.`);
		throw error;
	} finally {
		clearTimeout(timeout);
	}
}

async function loginBob(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
	const startedAt = Date.now();
	const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
	bobLog("login: starting IBM Bob SSO");

	const state = randomBytes(16).toString("hex");
	const callbackServer = await startCallbackServer(state);
	bobLog(`login: callback server listening at ${callbackServer.callbackUri} (+${elapsed()})`);

	const loginUrl = new URL(bobWebLoginUrl());
	loginUrl.searchParams.set("callback_uri", callbackServer.callbackUri);
	loginUrl.searchParams.set("state", state);

	const signal = callbacks.signal;
	let loginTimeout: ReturnType<typeof setTimeout> | undefined;
	let progressInterval: ReturnType<typeof setInterval> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		callbacks.onAuth({ url: loginUrl.toString() });
		bobLog(`login: browser opened for SSO (+${elapsed()})`);

		const timeoutMs = envInt("IBM_BOB_LOGIN_TIMEOUT_MS", 180_000);
		const timeout = new Promise<never>((_resolve, reject) => {
			loginTimeout = setTimeout(() => {
				bobLog(`login: SSO timed out after ${timeoutMs}ms (+${elapsed()})`);
				reject(new Error("IBM Bob SSO timed out."));
			}, timeoutMs);
		});

		const abort =
			signal === undefined
				? undefined
				: new Promise<never>((_resolve, reject) => {
						if (signal.aborted) {
							bobLog("login: cancelled (abort signal already fired)");
							reject(new Error("Login cancelled"));
							return;
						}
						onAbort = () => {
							bobLog(`login: cancelled via abort signal (+${elapsed()})`);
							reject(new Error("Login cancelled"));
						};
						signal.addEventListener("abort", onAbort, { once: true });
					});

		progressInterval = setInterval(() => {
			bobLog(`login: still waiting for SSO browser callback (+${elapsed()})`);
		}, Math.min(15_000, Math.max(5_000, Math.floor(timeoutMs / 12))));

		const races: Array<Promise<string | never>> = [callbackServer.code, timeout];
		if (abort) races.push(abort);
		const code = await Promise.race(races);
		bobLog(`login: SSO callback received (+${elapsed()})`);

		const credentials = credentialsFromTokenResponse(await postToken("/authn/v1/auth/token", { code }));
		bobLog(`login: access token exchanged (+${elapsed()})`);

		const withCatalog = await attachBobCredentials(credentials);
		bobLog(`login: model catalog attached (+${elapsed()})`);

		return withCatalog;
	} catch (error) {
		bobLog(`login: failed (+${elapsed()}): ${error instanceof Error ? error.message : String(error)}`);
		throw error;
	} finally {
		if (loginTimeout) clearTimeout(loginTimeout);
		if (progressInterval) clearInterval(progressInterval);
		if (onAbort && signal) signal.removeEventListener("abort", onAbort);
		callbackServer.close();
	}
}

async function refreshBobToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
	if (!credentials.refresh) throw new Error("No IBM Bob refresh token is available. Run /login ibm-bob again.");
	const refreshed = credentialsFromTokenResponse(
		await postToken("/authn/v1/auth/refresh", { refresh_token: credentials.refresh }),
		credentials.refresh,
	);
	// Token refresh runs inside pi-ai's locked credentials.modify (auth.json lock).
	// Avoid holding that global lock across a model-discovery network call when a
	// catalog is already cached; rediscovery still happens on login and whenever
	// no cached catalog exists.
	const existingCatalog = cachedCatalog(credentials);
	const existingPair = cachedRoutingPair(credentials);
	const legacySettings = readBobShellSettings();
	const needsRoutingDiscovery = !(env("IBM_BOB_INSTANCE_ID") ?? legacySettings?.ibm?.instanceId)
		|| !(env("IBM_BOB_TEAM_ID") ?? legacySettings?.ibm?.teamId);
	if (existingCatalog && (!needsRoutingDiscovery || existingPair)) {
		bobLog(`refresh: reusing cached catalog (${existingCatalog.length} models) and routing pair; skipping rediscovery`);
		return { ...refreshed, bobModelCatalog: existingCatalog, ...(existingPair ? { bobRoutingPair: existingPair } : {}) };
	}
	return attachBobCredentials(refreshed, credentials);
}

function modifyModelsFromCachedCatalog(
	models: Model<Api>[],
	credentials: OAuthCredentials,
	api: CompatibleApi,
	settings: BobShellSettings | undefined,
): Model<Api>[] {
	const otherProviders = models.filter((model) => model.provider !== PROVIDER_ID);

	// Resolve routing headers: env/legacy win; fall through to profile-discovered pair.
	const discoveredPair = cachedRoutingPair(credentials);
	const pair = resolveRoutingPair(settings, discoveredPair);
	const routingHeaders: Record<string, string> | undefined = pair
		? {
				...(pair.instanceId ? { "x-instance-id": pair.instanceId } : {}),
				...(pair.teamId ? { "x-team-id": pair.teamId } : {}),
		  }
		: undefined;

	if (!envBool("IBM_BOB_DISCOVER_MODELS", true)) {
		if (!routingHeaders) return models;
		// Even when catalog discovery is off, stamp routing headers on ibm-bob models.
		return [
			...otherProviders,
			...models
				.filter((m) => m.provider === PROVIDER_ID)
				.map((m) => ({ ...m, headers: { ...m.headers, ...routingHeaders } }) as Model<Api>),
		];
	}

	const catalog = cachedCatalog(credentials);
	const discovered = buildModels(api, catalog).map(
		(model) =>
			({
				...model,
				api: BOB_API,
				provider: PROVIDER_ID,
				baseUrl: providerRequestBaseUrl(api),
				...(routingHeaders ? { headers: routingHeaders } : {}),
			}) as Model<Api>,
	);
	return [...otherProviders, ...discovered];
}

export default async function (pi: ExtensionAPI) {
	const api = parseApi();
	const settings = readBobShellSettings();
	const headers = buildHeaders(settings);
	let catalog: BobDiscoveredModel[] | undefined;
	const apiKey = configuredApiKey();
	const apiKeyRef = providerApiKeyReference();
	if (apiKey && envBool("IBM_BOB_DISCOVER_MODELS", true)) {
		try {
			catalog = await fetchBobModelCatalog(apiKey.value, apiKeyAuthScheme(), settings);
		} catch (error) {
			console.warn(
				`pi-bob: ${error instanceof Error ? error.message : String(error)} Using configured fallback models.`,
			);
		}
	}

	pi.registerProvider(PROVIDER_ID, {
		name: "IBM Bob",
		baseUrl: providerRequestBaseUrl(api),
		...(apiKeyRef ? { apiKey: apiKeyRef } : {}),
		api: BOB_API,
		...(headers ? { headers } : {}),
		models: buildModels(api, catalog),
		streamSimple: (model, context, options) => streamBob(api, model, context, options),
		oauth: {
			name: "IBM Bob SSO",
			login: loginBob,
			refreshToken: refreshBobToken,
			getApiKey: (credentials) => credentials.access,
			modifyModels: (models, credentials) => modifyModelsFromCachedCatalog(models, credentials, api, settings),
		},
	});

	// Mirror Bob IDE's budget UX exactly:
	// - session_start + agent_settled: refresh the footer balance after each turn
	// - after_provider_response 402: the inference API signals budget exceeded;
	//   fetch the fresh profile and prompt once per session to give feedback
	//   (matches nJn in the IDE which fires on every 402 from the gateway).
	let feedbackPromptFired = false;

	const footerText = ({ percentage, usage, budgetLimit }: BobBudget) => {
		const limit = budgetLimit !== undefined ? `${budgetLimit}` : "unlimited";
		if (percentage <= 0) return `⚠️ BobCoins: exhausted (${usage}/${limit})`;
		return `${percentage < BUDGET_WARN_THRESHOLD ? "⚠️" : "🪙"} BobCoins: ${percentage}% remaining`;
	};

	const readBudget = async (modelRegistry: ExtensionContext["modelRegistry"]) => {
		const token = await modelRegistry.getApiKeyForProvider(PROVIDER_ID).catch(() => undefined)
			?? configuredApiKey()?.value;
		// /admin/v1/profile needs an SSO bearer token; an API key is not a JWT.
		if (!token || !jwtPayload(token)) return undefined;
		return fetchBobBudget(token, resolveRoutingPair(settings, undefined));
	};

	// Ask once per session whether to open the Bob feedback page. Bob rewards feedback
	// with extra credits, which is the only user-side way to top a spent allowance up.
	const offerFeedback = async (ui: ExtensionContext["ui"], budget: BobBudget) => {
		if (feedbackPromptFired) return;
		feedbackPromptFired = true;
		const limit = budget.budgetLimit !== undefined ? `${budget.budgetLimit}` : "unknown";
		const title = `⚠️ BobCoin budget almost gone (${budget.usage}/${limit})`;
		const message = `${title}\n\nGive feedback on Bob's performance and you'll be rewarded with extra credits. Open ${BOB_FEEDBACK_URL} now?`;
		// A timeout keeps an unanswered RPC dialog from holding a pending promise all session.
		if (await ui.confirm(title, message, { timeout: 60_000 }).catch(() => false)) {
			openInBrowser(BOB_FEEDBACK_URL);
		}
	};

	// Footer balance, refreshed at session start and after each turn. Also the only place
	// the low-budget prompt can fire on older pi versions, where a 402 never reaches an
	// extension (pi-ai before 1.6.1 reports no response for a failed request).
	const refreshBudget = ({ ui, modelRegistry }: ExtensionContext) =>
		(async () => {
			const budget = await readBudget(modelRegistry);
			if (!budget) return;
			ui.setStatus("bob-budget", footerText(budget));
			if (budget.percentage < BUDGET_WARN_THRESHOLD) await offerFeedback(ui, budget);
		})().catch(() => undefined);

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		feedbackPromptFired = false;
		void refreshBudget(ctx);
	});

	pi.on("agent_settled", (_event, ctx) => {
		// Only when Bob is the active provider; otherwise the profile call is wasted.
		if (!ctx.hasUI || ctx.model?.provider !== PROVIDER_ID) return;
		void refreshBudget(ctx);
	});

	pi.on("after_provider_response", (event, ctx) => {
		// A 402 from Bob usually means the monthly allowance is spent, but a bad
		// x-team-id returns the same status, so let the profile decide.
		if (event.status !== 402) return;
		if (!ctx.hasUI || ctx.model?.provider !== PROVIDER_ID) return;
		const { ui, modelRegistry } = ctx;
		void (async () => {
			const budget = await readBudget(modelRegistry);
			if (!budget) return;
			ui.setStatus("bob-budget", footerText(budget));
			if (budget.percentage < BUDGET_WARN_THRESHOLD) await offerFeedback(ui, budget);
		})().catch(() => undefined);
	});
}
