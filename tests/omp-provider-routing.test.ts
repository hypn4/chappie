import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type {
	BeforeSubagentSpawnEvent,
	ExtensionAPI as OmpExtensionAPI,
	ExtensionContext as OmpExtensionContext,
	ProviderConfig as OmpProviderConfig,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import {
	createOmpPrimaryContextMessage,
	hasOmpPrimaryContext,
} from "../src/omp-primary-context.ts";
import { createOmpChappieProvider } from "../src/provider.omp.ts";
import type { ProviderOutput } from "../src/provider-core.ts";

// Routing tests need only the provider/id fields consumed by Chappie.
const model = {
	api: "chappie",
	provider: "chappie",
	id: "chatgpt",
} as unknown as Model<Api>;

// Session-scoped request hooks, with a process-wide last-registered provider.
// These are callback fixtures, not agents or model calls.
function owner(
	id: string,
	start?: (output: ProviderOutput) => Promise<void>,
	generate?: (
		output: ProviderOutput,
		kind: string,
		sessionId: string,
	) => Promise<void>,
) {
	let currentId = id;
	let provider: string | undefined = "chappie";
	const handlers = new Map<
		string,
		Array<(event: unknown, ctx: OmpExtensionContext) => unknown>
	>();
	const context = {
		get model() {
			return provider === undefined ? undefined : { provider };
		},
		sessionManager: { getSessionId: () => currentId },
	} as unknown as OmpExtensionContext;
	const api = {
		on(
			name: string,
			handler: (event: unknown, ctx: OmpExtensionContext) => unknown,
		) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
	} as unknown as OmpExtensionAPI;
	const starts: string[] = [];
	const observedProviders: Array<string | undefined> = [];
	const config = createOmpChappieProvider(
		async (output, sessionId) => {
			starts.push(sessionId);
			if (start) return start(output);
			output.text(currentId);
			output.done();
		},
		async (output, request, sessionId) => {
			if (generate) return generate(output, request.kind, sessionId);
			throw new Error("unexpected generation");
		},
		api,
		(ctx) => observedProviders.push(ctx.model?.provider),
	);
	async function emit(name: string, event: unknown) {
		let response: unknown;
		for (const handler of handlers.get(name) ?? [])
			response = await handler(event, context);
		return response;
	}
	async function onPayload(payload: unknown) {
		let result = payload;
		for (const handler of handlers.get("before_provider_request") ?? []) {
			const next = await handler(
				{ type: "before_provider_request", payload: result },
				context,
			);
			if (next !== undefined) result = next;
		}
		return result;
	}
	return {
		config,
		starts,
		observedProviders,
		emit,
		onPayload,
		options: () => ({ sessionId: currentId, onPayload }),
		switchTo(value: string) {
			currentId = value;
		},
		setProvider(value: string | undefined) {
			provider = value;
		},
	};
}

async function result(
	config: OmpProviderConfig,
	options?: SimpleStreamOptions,
	context?: Context,
) {
	const primarySessionId =
		typeof options?.sessionId === "string" ? options.sessionId : "";
	const requestContext = context ?? {
		messages: [createOmpPrimaryContextMessage(primarySessionId)],
	};
	const stream = config.streamSimple?.(model, requestContext, options);
	assert.ok(stream);
	return await stream.result();
}

test("Chappie parents block task and eval subagents regardless of the child model", async () => {
	const a = owner("A");
	for (const invocationKind of ["task", "eval"] as const) {
		for (const patterns of [[], ["other/child-model"]]) {
			const event: BeforeSubagentSpawnEvent = {
				type: "before_subagent_spawn",
				agent: "worker",
				invocationKind,
				patterns,
			};
			const decision = await a.emit(event.type, event);
			assert.ok(decision && typeof decision === "object");
			assert.ok("block" in decision);
			assert.equal(decision.block, true);
			assert.ok("reason" in decision);
			assert.ok(typeof decision.reason === "string");
			assert.ok(decision.reason.length > 0);
		}
	}
	assert.deepEqual(a.starts, []);
	assert.equal((await result(a.config, a.options())).stopReason, "stop");
	assert.deepEqual(a.starts, ["A"]);
});

test("subagent blocking follows the current parent model without changing other sessions", async () => {
	const a = owner("A");
	const event: BeforeSubagentSpawnEvent = {
		type: "before_subagent_spawn",
		agent: "worker",
		invocationKind: "task",
		patterns: ["chappie/chatgpt"],
	};
	for (const [provider, blocked] of [
		["other", false],
		["chappie", true],
		[undefined, false],
		["other", false],
		["chappie", true],
	] as const) {
		a.setProvider(provider);
		const decision = await a.emit(event.type, event);
		if (blocked) {
			assert.ok(decision && typeof decision === "object");
			assert.ok("block" in decision);
			assert.equal(decision.block, true);
		} else {
			assert.equal(decision, undefined);
		}
	}
	assert.deepEqual(a.starts, []);
});

test("the latest provider registration routes each request through its owning session hook", async () => {
	const a = owner("A");
	const b = owner("B");
	const latest = b.config;
	for (const target of [a, b, a]) {
		const reply = await result(latest, target.options());
		assert.equal(reply.stopReason, "stop");
	}
	assert.deepEqual(a.starts, ["A", "A"]);
	assert.deepEqual(b.starts, ["B"]);
});

test("auxiliary requests cannot claim an owner even while its slot is empty", async () => {
	const a = owner("A");
	for (const options of [
		undefined,
		{},
		{ sessionId: "A" },
		{ sessionId: "label", onPayload: a.onPayload },
		{ onPayload: a.onPayload },
	]) {
		const reply = await result(a.config, options);
		assert.equal(reply.stopReason, "error");
		assert.match(reply.errorMessage ?? "", /session|auxiliary|request hook/i);
	}
	assert.deepEqual(a.starts, []);
	assert.equal((await result(a.config, a.options())).stopReason, "stop");
});

test("a marked handoff with the session hook cannot claim an idle primary", async () => {
	const a = owner("A");
	const b = owner("B");
	const context = { messages: [createOmpPrimaryContextMessage("A")] };
	// The transport prefix is the provider ID, not persistent owner A.
	const rotated = { ...a.options(), sessionId: "fresh-A" };
	const side = await result(
		b.config,
		{ ...rotated, sessionId: "fresh-A:side:000074aa27b12345" },
		context,
	);
	assert.equal(side.stopReason, "error");
	assert.deepEqual(side.content, []);
	assert.deepEqual(a.observedProviders, []);
	assert.deepEqual(a.starts, []);

	const primary = await result(b.config, rotated, context);
	assert.equal(primary.stopReason, "stop");
	assert.deepEqual(primary.content, [{ type: "text", text: "A" }]);
	assert.deepEqual(a.starts, ["A"]);
	assert.deepEqual(b.starts, []);
});

test("shutdown of the last registration leaves a surviving owner routable", async () => {
	const a = owner("A");
	const b = owner("B");
	await b.emit("session_shutdown", {});
	assert.equal((await result(b.config, b.options())).stopReason, "error");
	assert.equal((await result(b.config, a.options())).stopReason, "stop");
	assert.deepEqual(b.starts, []);
	assert.deepEqual(a.starts, ["A"]);
});

test("session switches reject stale identities without falling back to another owner", async () => {
	const a = owner("A");
	const stale = a.options();
	a.switchTo("C");
	assert.equal((await result(a.config, stale)).stopReason, "error");
	assert.equal((await result(a.config, a.options())).stopReason, "stop");
	assert.deepEqual(a.starts, ["C"]);
});

test("shutdown or a model change while request hooks await cannot start a stale owner", async () => {
	for (const invalidate of ["shutdown", "model", "session"] as const) {
		const a = owner("A");
		const options = a.options();
		options.onPayload = async (payload: unknown) => {
			const routed = await a.onPayload(payload);
			if (invalidate === "shutdown") await a.emit("session_shutdown", {});
			else if (invalidate === "model") a.setProvider("other");
			else a.switchTo("C");
			return routed;
		};
		assert.equal(
			(await result(a.config, options)).stopReason,
			"error",
			invalidate,
		);
		assert.deepEqual(a.starts, [], invalidate);
	}
});

test("cancellation while a request hook awaits does not claim a provider slot", async () => {
	const a = owner("A");
	const controller = new AbortController();
	const options = {
		...a.options(),
		signal: controller.signal,
		onPayload: async (payload: unknown) => {
			const routed = await a.onPayload(payload);
			controller.abort();
			return routed;
		},
	};
	assert.equal((await result(a.config, options)).stopReason, "aborted");
	assert.deepEqual(a.starts, []);
});

test("stale or cancelled compaction routes never start a generation owner", async () => {
	for (const invalidate of [
		"shutdown",
		"model",
		"session",
		"cancel",
	] as const) {
		let generations = 0;
		const a = owner("A", undefined, async (output) => {
			generations++;
			output.text("summary");
			output.done();
		});
		const controller = new AbortController();
		const options: SimpleStreamOptions = {
			...a.options(),
			signal: controller.signal,
			codexCompaction: {} as NonNullable<
				SimpleStreamOptions["codexCompaction"]
			>,
		};
		options.onPayload = async (payload: unknown) => {
			const routed = await a.onPayload(payload);
			if (invalidate === "shutdown") await a.emit("session_shutdown", {});
			else if (invalidate === "model") a.setProvider("other");
			else if (invalidate === "session") a.switchTo("C");
			else controller.abort();
			return routed;
		};
		const reply = await result(a.config, options, {
			messages: [{ role: "user", content: "compact", timestamp: Date.now() }],
		});
		assert.ok(
			reply.stopReason === "error" || reply.stopReason === "aborted",
			invalidate,
		);
		assert.equal(generations, 0, invalidate);
	}
});

test("a marked handoff cannot replace or cancel an open primary request", async () => {
	const entered = Promise.withResolvers<void>();
	let primary: ProviderOutput | undefined;
	const a = owner("A", async (output) => {
		if (primary) {
			output.done();
			return;
		}
		primary = output;
		entered.resolve();
		await output.finished;
	});
	const pending = result(a.config, a.options());
	try {
		await entered.promise;
		const controller = new AbortController();
		const side = await result(
			a.config,
			{
				...a.options(),
				sessionId: "A:side:000074aa27b12345",
				signal: controller.signal,
			},
			{ messages: [createOmpPrimaryContextMessage("A")] },
		);
		assert.equal(side.stopReason, "error");
		assert.deepEqual(side.content, []);
		controller.abort();
		assert.ok(primary);
		assert.equal(primary.closed, false);
		assert.deepEqual(a.observedProviders, ["chappie"]);
		assert.deepEqual(a.starts, ["A"]);
		primary.text("native continuation");
		primary.done();
		assert.deepEqual((await pending).content, [
			{ type: "text", text: "native continuation" },
		]);
	} finally {
		primary?.done();
		await pending;
	}
});

test("auxiliary prompts sharing a session hook cannot be mistaken for a native turn", async () => {
	const a = owner("A");
	const reply = await result(a.config, a.options(), {
		messages: [
			{ role: "user", content: "Summarize a label", timestamp: Date.now() },
		],
	});
	assert.equal(reply.stopReason, "error");
	assert.match(reply.errorMessage ?? "", /auxiliary/i);
	assert.deepEqual(a.starts, []);
	assert.deepEqual(a.observedProviders, []);
});

test("primary provenance survives extra OMP context while auxiliary prompts remain rejected", async () => {
	const a = owner("A");
	const primary = {
		messages: [
			createOmpPrimaryContextMessage("A"),
			{
				role: "developer" as const,
				content: "OMP injected context",
				attribution: "agent" as const,
				timestamp: Date.now(),
			},
		],
	};
	assert.equal(hasOmpPrimaryContext(primary, "A"), true);
	assert.equal(
		(await result(a.config, a.options(), primary)).stopReason,
		"stop",
	);
	assert.deepEqual(a.starts, ["A"]);
	assert.deepEqual(a.observedProviders, ["chappie"]);

	const wrongSession = await result(a.config, a.options(), {
		messages: [createOmpPrimaryContextMessage("B")],
	});
	assert.equal(wrongSession.stopReason, "error");
	assert.match(wrongSession.errorMessage ?? "", /auxiliary/i);
	assert.deepEqual(a.starts, ["A"]);
	assert.deepEqual(a.observedProviders, ["chappie"]);

	const auxiliary = await result(a.config, a.options(), {
		messages: [
			{ role: "user", content: "Summarize a label", timestamp: Date.now() },
		],
	});
	assert.equal(auxiliary.stopReason, "error");
	assert.match(auxiliary.errorMessage ?? "", /auxiliary/i);
	assert.deepEqual(a.starts, ["A"]);
	assert.deepEqual(a.observedProviders, ["chappie"]);
});

test("separately loaded provider modules still use the caller's hook", async () => {
	const a = owner("A");
	const duplicate: typeof import("../src/provider.omp.ts") = await import(
		new URL("../src/provider.omp.ts?isolated-copy", import.meta.url).href
	);
	const foreign = duplicate.createOmpChappieProvider(
		async () => {
			throw new Error("wrong owner");
		},
		async () => {
			throw new Error("wrong generation owner");
		},
		{ on() {} },
	);
	assert.equal((await result(foreign, a.options())).stopReason, "stop");
	assert.deepEqual(a.starts, ["A"]);
});

test("unrelated provider payloads are not modified by the Chappie hook", async () => {
	const a = owner("A");
	const payload = {
		model: "unrelated",
		messages: [{ role: "user", content: "hello" }],
	};
	assert.equal(await a.onPayload(payload), payload);
	assert.deepEqual(a.starts, []);
	assert.deepEqual(a.observedProviders, []);
});

test("recognized compaction requests use a separate generation route", async () => {
	const handlers = new Map<
		string,
		Array<(event: unknown, ctx: OmpExtensionContext) => unknown>
	>();
	const context = {
		model: { provider: "chappie" },
		sessionManager: { getSessionId: () => "A" },
	} as unknown as OmpExtensionContext;
	const api = {
		on(
			name: string,
			handler: (event: unknown, ctx: OmpExtensionContext) => unknown,
		) {
			const values = handlers.get(name) ?? [];
			values.push(handler);
			handlers.set(name, values);
		},
	} as unknown as OmpExtensionAPI;
	const generations: string[] = [];
	const onPayload = async (payload: unknown) => {
		let value = payload;
		for (const handler of handlers.get("before_provider_request") ?? []) {
			const next = await handler(
				{ type: "before_provider_request", payload: value },
				context,
			);
			if (next !== undefined) value = next;
		}
		return value;
	};
	const config = Reflect.apply(createOmpChappieProvider, undefined, [
		async () => {
			throw new Error("primary route must not run");
		},
		async (output: ProviderOutput, request: { kind: string }) => {
			generations.push(request.kind);
			output.text("summary");
			output.done();
		},
		api,
	]) as OmpProviderConfig;
	const reply = await result(
		config,
		{
			sessionId: "A",
			onPayload,
			codexCompaction: {} as NonNullable<
				SimpleStreamOptions["codexCompaction"]
			>,
		},
		{
			messages: [
				{ role: "user", content: "compact this", timestamp: Date.now() },
			],
		},
	);
	assert.equal(reply.stopReason, "stop");
	assert.deepEqual(generations, ["compaction"]);
});

test("provider identity rotation keeps native execution on the persistent owner", async () => {
	const a = owner("A");
	const b = owner("B");
	for (const providerSessionId of [
		"A",
		"fresh-A",
		"clear-A",
		"fresh-again-A",
		"fresh-A:side:legacy",
	]) {
		const options = { ...a.options(), sessionId: providerSessionId };
		const reply = await result(b.config, options, {
			messages: [createOmpPrimaryContextMessage("A")],
		});
		assert.equal(
			reply.stopReason,
			"stop",
			reply.errorMessage ?? "native rotation",
		);
		assert.equal(options.sessionId, providerSessionId);
	}
	assert.deepEqual(a.starts, ["A", "A", "A", "A", "A"]);
	assert.deepEqual(b.starts, []);
});

test("recognized compaction takes precedence over the side transport namespace", async () => {
	const generations: Array<[string, string]> = [];
	const a = owner("A", undefined, async (output, kind, sessionId) => {
		generations.push([kind, sessionId]);
		output.text("summary");
		output.done();
	});
	const b = owner("B");
	const reply = await result(
		b.config,
		{
			...a.options(),
			sessionId: "fresh-A:side:000074aa27b12345",
			codexCompaction: {} as NonNullable<
				SimpleStreamOptions["codexCompaction"]
			>,
		},
		{ messages: [createOmpPrimaryContextMessage("A")] },
	);
	assert.equal(
		reply.stopReason,
		"stop",
		reply.errorMessage ?? "compaction rotation",
	);
	assert.deepEqual(generations, [["compaction", "A"]]);
	assert.deepEqual(a.starts, []);
	assert.deepEqual(b.starts, []);
});

test("rotated provider requests reject missing, foreign and conflicting provenance", async () => {
	const a = owner("A");
	for (const messages of [
		[],
		[createOmpPrimaryContextMessage("B")],
		[createOmpPrimaryContextMessage("A"), createOmpPrimaryContextMessage("B")],
		JSON.parse(JSON.stringify([createOmpPrimaryContextMessage("A")])),
	]) {
		const reply = await result(
			a.config,
			{ ...a.options(), sessionId: "fresh-A" },
			{ messages },
		);
		assert.equal(reply.stopReason, "error");
	}
	assert.deepEqual(a.starts, []);
	assert.deepEqual(a.observedProviders, []);
});

test("rotated requests cannot outlive their owner while request hooks await", async () => {
	for (const invalidate of [
		"shutdown",
		"model",
		"session",
		"cancel",
	] as const) {
		for (const compaction of [false, true]) {
			const starts: string[] = [];
			const a = owner(
				"A",
				async (output) => {
					starts.push("primary");
					output.done();
				},
				async (output) => {
					starts.push("compaction");
					output.done();
				},
			);
			const controller = new AbortController();
			const options: SimpleStreamOptions = {
				...a.options(),
				sessionId: "fresh-A",
				signal: controller.signal,
				...(compaction
					? {
							codexCompaction: {} as NonNullable<
								SimpleStreamOptions["codexCompaction"]
							>,
						}
					: {}),
				onPayload: async (payload) => {
					const routed = await a.onPayload(payload);
					if (invalidate === "shutdown") await a.emit("session_shutdown", {});
					else if (invalidate === "model") a.setProvider("other");
					else if (invalidate === "session") a.switchTo("B");
					else controller.abort();
					return routed;
				},
			};
			const reply = await result(a.config, options, {
				messages: [createOmpPrimaryContextMessage("A")],
			});
			assert.ok(reply.stopReason === "error" || reply.stopReason === "aborted");
			assert.deepEqual(starts, []);
		}
	}
});
