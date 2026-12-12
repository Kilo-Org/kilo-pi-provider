import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { finished } from "node:stream/promises";
import type { OAuthLoginCallbacks } from "@earendil-works/pi-ai";

const HOST = "127.0.0.1";
const CALLBACK_PATH = "/callback";
const WAIT_MS = 10 * 60_000;

const pageHeaders = {
	"Content-Type": "text/html; charset=utf-8",
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
	"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
	Connection: "close",
};

function reply(response: ServerResponse, status: number, message: string): void {
	response.writeHead(status, pageHeaders);
	response.end(
		`<!doctype html><html lang="en"><meta charset="utf-8"><title>Kilo sign-in</title><style>body{font:1rem system-ui;max-width:36rem;margin:10vh auto;padding:0 1rem}</style><h1>Kilo sign-in</h1><p>${message}</p></html>`,
	);
}

type Callback = { kind: "code"; code: string } | { kind: "oauth_error"; error: string };
type ListenerState = { kind: "waiting" } | { kind: "redeeming" } | { kind: "settled" };

function parseCallback(query: URLSearchParams, expectedState: Buffer, issuer: string): Callback | undefined {
	const states = query.getAll("state");
	if (states.length !== 1) return;
	const state = Buffer.from(states[0] ?? "");
	if (state.length !== expectedState.length || !timingSafeEqual(state, expectedState)) return;
	const issuers = query.getAll("iss");
	if (issuers.length !== 1 || issuers[0] !== issuer) return;
	const codes = query.getAll("code");
	const errors = query.getAll("error");
	if (codes.length === 1 && codes[0] && errors.length === 0) return { kind: "code", code: codes[0] };
	if (errors.length === 1 && errors[0] && codes.length === 0) return { kind: "oauth_error", error: errors[0] };
}

export async function runLoopbackLogin<T>(
	issuer: string,
	authorizeParams: Record<string, string>,
	{ onAuth, signal }: Pick<OAuthLoginCallbacks, "onAuth" | "signal">,
	redeem: (code: string, redirectUri: string, verifier: string) => Promise<T>,
): Promise<{ kind: "bind_failed" } | { kind: "completed"; result: T }> {
	const server = createServer();
	try {
		try {
			server.listen(0, HOST);
			await once(server, "listening");
		} catch {
			return { kind: "bind_failed" };
		}
		const address = server.address();
		if (!address || typeof address === "string") return { kind: "bind_failed" };
		if (signal?.aborted) throw new Error("Login cancelled");

		const host = `${HOST}:${address.port}`;
		const redirectUri = `http://${host}${CALLBACK_PATH}`;
		const state = randomBytes(32).toString("base64url");
		const expectedState = Buffer.from(state);
		const verifier = randomBytes(32).toString("base64url");
		const authorizeUrl = new URL("/authorize", issuer);
		authorizeUrl.search = new URLSearchParams({
			...authorizeParams,
			response_type: "code",
			redirect_uri: redirectUri,
			state,
			code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			code_challenge_method: "S256",
		}).toString();

		const callback = Promise.withResolvers<{ result: Callback; response: ServerResponse }>();
		let listener: ListenerState = { kind: "waiting" };
		const failWait = (error: Error) => {
			if (listener.kind !== "waiting") return;
			listener = { kind: "settled" };
			callback.reject(error);
		};
		const abort = () => failWait(new Error("Login cancelled"));
		const timer = setTimeout(() => failWait(new Error("Authentication timed out. Please try again.")), WAIT_MS);
		signal?.addEventListener("abort", abort, { once: true });
		server.on("error", failWait);
		server.on("request", (request, response) => {
			const target = request.url ?? "";
			const queryStart = target.indexOf("?");
			const path = queryStart === -1 ? target : target.slice(0, queryStart);
			if (path !== CALLBACK_PATH) return reply(response, 404, "Page not found.");
			const hosts = request.headersDistinct.host;
			if (
				request.method !== "GET" ||
				hosts?.length !== 1 ||
				hosts[0] !== host ||
				target.includes("#") ||
				/%(?![a-f0-9]{2})/iu.test(target)
			) {
				return reply(response, 400, "Invalid sign-in callback.");
			}
			const result = parseCallback(new URLSearchParams(target.slice(queryStart + 1)), expectedState, issuer);
			if (!result) return reply(response, 400, "Invalid sign-in callback.");
			if (listener.kind !== "waiting") return reply(response, 200, "Return to Pi to check your sign-in.");
			listener = { kind: "redeeming" };
			callback.resolve({ result, response });
		});

		try {
			onAuth({
				url: authorizeUrl.href,
				instructions: "Complete sign-in in your browser. Use KILO_DEVICE_AUTH=1 for device code sign-in.",
			});
		} catch (error) {
			callback.reject(error);
		}
		const { result, response } = await callback.promise.finally(() => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
		});

		let status = 400;
		let message = "Kilo sign-in failed. Return to Pi for details.";
		try {
			if (result.kind === "oauth_error") {
				throw new Error(
					result.error === "access_denied" ? "Authorization denied by user." : "Kilo authorization failed.",
				);
			}
			const completed = await redeem(result.code, redirectUri, verifier);
			status = 200;
			message = "Return to Pi to finish signing in";
			return { kind: "completed", result: completed };
		} finally {
			listener = { kind: "settled" };
			// A disconnected browser does not undo a successful token exchange.
			const flushed = finished(response, { cleanup: true }).catch(() => undefined);
			reply(response, status, message);
			await flushed;
		}
	} finally {
		server.close();
		server.closeAllConnections?.();
	}
}
