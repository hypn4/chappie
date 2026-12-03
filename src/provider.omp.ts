import type {
	ExtensionAPI as OmpExtensionAPI,
	ExtensionContext as OmpExtensionContext,
	ProviderConfig as OmpProviderConfig,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { Snowflake } from "@oh-my-pi/pi-utils";
import type { ModelRequest } from "./ipc.ts";
import { getOmpPrimarySessionId } from "./omp-primary-context.ts";
import { createChappieStream, type ProviderOutput } from "./provider-core.ts";

const CHAPPIE_API = "chappie";
const CHAPPIE_LOCAL_API_KEY = "chappie-local";
const CHAPPIE_LOCAL_BASE_URL = "http://127.0.0.1";

// OMP can load multiple copies of an extension in one process. Symbols share
// this local-only contract without storing sessions in a global registry.
const requestTag = Symbol.for("@hypn4/chappie/omp-request/v2");
const routeTag = Symbol.for("@hypn4/chappie/omp-route/v2");
type Start = (output: ProviderOutput, sessionId: string) => Promise<void>;
type Generate = (
	output: ProviderOutput,
	request: ModelRequest,
	sessionId: string,
) => Promise<void>;
type ObserveProviderRequest = (context: OmpExtensionContext) => void;
interface OmpRequest {
	[requestTag]: true;
	providerSessionId: string;
	// Absent only for recognized compaction, which uses its caller's hook.
	sessionId?: string;
	generation?: ModelRequest;
}
interface RoutedRequest extends OmpRequest {
	sessionId: string;
	[routeTag]: (output: ProviderOutput, sessionId: string) => Promise<void>;
}

function isRequest(value: unknown): value is OmpRequest {
	return (
		typeof value === "object" &&
		value !== null &&
		requestTag in value &&
		value[requestTag] === true &&
		"providerSessionId" in value &&
		typeof value.providerSessionId === "string" &&
		(!("sessionId" in value) || typeof value.sessionId === "string")
	);
}

function isRouted(value: unknown): value is RoutedRequest {
	return (
		isRequest(value) &&
		typeof value.sessionId === "string" &&
		value.sessionId.length > 0 &&
		routeTag in value &&
		typeof value[routeTag] === "function"
	);
}

type OmpStreamSimple = NonNullable<OmpProviderConfig["streamSimple"]>;

function isOmpSideRequest(sessionId: string): boolean {
	// OMP's handoff gets its own stream ID but shares the primary context and
	// onPayload. The prefix can be a rotated ID, not the persistent owner.
	const separator = ":side:";
	const index = sessionId.lastIndexOf(separator);
	return (
		index > 0 && Snowflake.valid(sessionId.slice(index + separator.length))
	);
}

// This dispatcher must not close over an extension's LocalSession: OMP's
// custom API registration is process-wide, but onPayload belongs to the caller.
const streamSimple: OmpStreamSimple = (model, context, options) => {
	const stream = createChappieStream(async (output) => {
		const providerSessionId = options?.sessionId;
		if (!providerSessionId || !options?.onPayload) {
			throw new Error(
				"Chappie requires an OMP session request hook; auxiliary model requests are not supported.",
			);
		}
		const generation: ModelRequest | undefined = options.codexCompaction
			? { kind: "compaction", input: context }
			: undefined;
		if (!generation && isOmpSideRequest(providerSessionId)) {
			throw new Error("Chappie does not serve auxiliary OMP side requests.");
		}
		const sessionId = getOmpPrimarySessionId(context);
		if (!generation && !sessionId) {
			throw new Error(
				"Chappie cannot answer auxiliary model prompts; use the ChatGPT-controlled session instead.",
			);
		}
		const payload: OmpRequest = {
			[requestTag]: true,
			providerSessionId,
			...(sessionId ? { sessionId } : {}),
			...(generation ? { generation } : {}),
		};
		const routed = await options.onPayload(payload, model, options.signal);
		if (output.closed) return;
		if (
			!isRouted(routed) ||
			routed.providerSessionId !== providerSessionId ||
			(sessionId !== undefined && routed.sessionId !== sessionId)
		) {
			throw new Error(
				`Chappie has no owning OMP session for provider request ${providerSessionId}; auxiliary model requests are not supported.`,
			);
		}
		await routed[routeTag](output, routed.sessionId);
	});
	return stream(model, context, options);
};

export function createOmpChappieProvider(
	start: Start,
	generate: Generate,
	api: Pick<OmpExtensionAPI, "on">,
	observeProviderRequest?: ObserveProviderRequest,
): OmpProviderConfig {
	let disposed = false;
	api.on("session_shutdown", () => {
		disposed = true;
	});
	api.on("before_subagent_spawn", (_event, context) => {
		if (context.model?.provider !== CHAPPIE_API) return;
		return {
			block: true,
			reason:
				"Chappie sessions do not run OMP subagents. Continue the current task inline with native tools.",
		};
	});
	api.on("before_provider_request", (event, context) => {
		const request = event.payload;
		if (!isRequest(request)) return;
		const ownerSessionId = context.sessionManager.getSessionId();
		if (request.sessionId !== undefined && request.sessionId !== ownerSessionId)
			return;
		observeProviderRequest?.(context);
		const ownsRequest = () =>
			!disposed &&
			context.model?.provider === CHAPPIE_API &&
			context.sessionManager.getSessionId() === ownerSessionId;
		if (!ownsRequest()) return;
		const routed: RoutedRequest = {
			...request,
			sessionId: ownerSessionId,
			[routeTag]: async (output, sessionId) => {
				// Hooks may await while the owner changes model/session or shuts down.
				if (!ownsRequest() || sessionId !== ownerSessionId)
					throw new Error("Chappie's owning OMP session is no longer active");
				if (request.generation)
					await generate(output, request.generation, sessionId);
				else await start(output, sessionId);
			},
		};
		return routed;
	});

	return {
		// OMP validates custom providers as HTTP endpoints. These sentinel values
		// satisfy registration; the local stream never uses them for network I/O.
		baseUrl: CHAPPIE_LOCAL_BASE_URL,
		apiKey: CHAPPIE_LOCAL_API_KEY,
		api: CHAPPIE_API,
		streamSimple,
		models: [
			{
				id: "chatgpt",
				name: "ChatGPT",
				api: CHAPPIE_API,
				reasoning: false,
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000_000,
				maxTokens: 1_000_000_000,
			},
		],
	};
}
