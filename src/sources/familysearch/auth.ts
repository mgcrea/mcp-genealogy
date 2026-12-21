// Signing in to FamilySearch: OAuth 2 authorization code with PKCE, as its native-app guide
// asks (developers.familysearch.org/main/docs/native-and-mobile-apps, read 2026-12-19). The
// system browser shows FamilySearch's own sign-in page, which redirects to a loopback address
// this process listens on for the few minutes a sign-in takes. No client secret exists for a
// native app, and the user's password never passes through here.
//
// The access token lives in this process's memory and nowhere else: nothing is written to
// disk, so a restart means signing in again. FamilySearch ends a session after 60 minutes
// unused or 24 hours, and gives native apps no refresh token ("not available for general use").

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

import type { FamilySearchConfig } from "#/config";
import type { Logger } from "#/log";
import { FamilySearchApiError } from "#/sources/familysearch/errors";

const IDLE_MS = 60 * 60_000;
const MAX_AGE_MS = 24 * 60 * 60_000;
/** How long the loopback listener waits for the browser to come back. */
export const LOGIN_WINDOW_MS = 5 * 60_000;

const base64url = (bytes: Buffer): string => bytes.toString("base64url");

export const pkceChallenge = (verifier: string): string =>
  base64url(createHash("sha256").update(verifier).digest());

const openInBrowser = (url: string): Promise<void> =>
  new Promise((resolve) => {
    const command =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? undefined
          : "xdg-open";
    if (!command) return resolve();
    // A failure is not an error: the caller is handed the URL to open by hand.
    execFile(command, [url], () => resolve());
  });

export type LoginOutcome =
  | { status: "signed-in" }
  | { status: "pending"; url: string }
  | { status: "failed"; error: string };

type Pending = {
  url: string;
  server: Server;
  settled: Promise<LoginOutcome>;
  timer: NodeJS.Timeout;
};

export type FamilySearchAuthOptions = {
  config: FamilySearchConfig;
  fetch?: typeof fetch;
  logger?: Logger;
  now?: () => number;
  /** Tests pass a function that plays the browser. */
  openBrowser?: (url: string) => Promise<void>;
};

const page = (title: string, body: string): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font: 16px -apple-system, sans-serif; margin: 4em auto; max-width: 30em">` +
  `<h1 style="font-size: 1.3em">${title}</h1><p>${body}</p></body>`;

export class FamilySearchAuth {
  private readonly config: FamilySearchConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: Logger | undefined;
  private readonly now: () => number;
  private readonly openBrowser: (url: string) => Promise<void>;
  private session: { accessToken: string; obtainedAt: number; usedAt: number } | undefined;
  private pending: Pending | undefined;

  constructor(opts: FamilySearchAuthOptions) {
    this.config = opts.config;
    this.fetchImpl = opts.fetch ?? fetch;
    this.logger = opts.logger;
    this.now = opts.now ?? Date.now;
    this.openBrowser = opts.openBrowser ?? openInBrowser;
  }

  /** The token to send, or undefined when there is no session FamilySearch would still accept. */
  accessToken(): string | undefined {
    const s = this.session;
    if (!s) return undefined;
    const now = this.now();
    if (now - s.obtainedAt >= MAX_AGE_MS || now - s.usedAt >= IDLE_MS) {
      this.session = undefined;
      return undefined;
    }
    return s.accessToken;
  }

  /** A request went out with the token: FamilySearch's idle clock starts again. */
  touch(): void {
    if (this.session) this.session.usedAt = this.now();
  }

  /** FamilySearch answered 401: the session is over, whatever the clocks here say. */
  invalidate(): void {
    this.session = undefined;
  }

  status(): { signedIn: boolean; signInPending: boolean; sessionAgeMinutes?: number } {
    const signedIn = this.accessToken() !== undefined;
    return {
      signedIn,
      signInPending: this.pending !== undefined,
      ...(this.session
        ? { sessionAgeMinutes: Math.floor((this.now() - this.session.obtainedAt) / 60_000) }
        : {}),
    };
  }

  /**
   * Start a sign-in, or rejoin the one in progress, and wait up to `waitMs` for the browser
   * to come back. "pending" means the listener is still up: call again to keep waiting.
   */
  async login(waitMs: number): Promise<LoginOutcome> {
    const pending = this.pending ?? (await this.start());
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<LoginOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ status: "pending", url: pending.url }), waitMs);
    });
    try {
      return await Promise.race([pending.settled, waited]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Stop listening; a sign-in in progress is abandoned. */
  close(): void {
    const p = this.pending;
    if (!p) return;
    this.pending = undefined;
    clearTimeout(p.timer);
    p.server.close();
    p.server.closeAllConnections();
  }

  private async start(): Promise<Pending> {
    const redirect = new URL(this.config.redirectUri);
    const verifier = base64url(randomBytes(48));
    const state = base64url(randomBytes(24));
    const authorize = new URL("/cis-web/oauth2/v3/authorization", this.config.identBaseUrl);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: this.config.appKey,
      redirect_uri: this.config.redirectUri,
      state,
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: "S256",
    }).toString();

    let settle!: (outcome: LoginOutcome) => void;
    const settled = new Promise<LoginOutcome>((resolve) => {
      settle = resolve;
    });

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", redirect.origin);
      const html = (status: number, title: string, body: string): void => {
        res
          .writeHead(status, { "content-type": "text/html; charset=utf-8" })
          .end(page(title, body));
      };
      // Anything but the redirect carrying this sign-in's state is someone else's request.
      if (url.pathname !== redirect.pathname || url.searchParams.get("state") !== state) {
        return html(404, "Not found", "This address only receives a FamilySearch sign-in.");
      }
      const finish = (outcome: LoginOutcome): void => {
        if (outcome.status === "signed-in") {
          html(200, "Signed in to FamilySearch", "You can close this tab.");
        } else if (outcome.status === "failed") {
          html(400, "Sign-in failed", "The agent that asked has the details.");
        }
        this.close();
        settle(outcome);
      };
      const denied = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      if (denied || !code) {
        const why = url.searchParams.get("error_description") ?? denied ?? "no code came back";
        return finish({ status: "failed", error: `FamilySearch did not sign in: ${why}` });
      }
      this.exchange(code, verifier).then(
        () => finish({ status: "signed-in" }),
        (err: unknown) =>
          finish({ status: "failed", error: err instanceof Error ? err.message : String(err) }),
      );
    });

    const host = redirect.hostname.replace(/^\[|\]$/g, "");
    await new Promise<void>((resolve, reject) => {
      server.once("error", (err: NodeJS.ErrnoException) =>
        reject(
          new FamilySearchApiError(
            `Cannot listen on ${redirect.host} for the sign-in redirect: ${err.code ?? err.message}.`,
            {
              status: 0,
              remedy:
                err.code === "EADDRINUSE"
                  ? "Another program holds that port. Quit it, or register another loopback redirect URI with FamilySearch and set FAMILYSEARCH_REDIRECT_URI."
                  : "Check FAMILYSEARCH_REDIRECT_URI: it must be http://127.0.0.1:<port>/<path>.",
            },
          ),
        ),
      );
      server.listen(Number(redirect.port), host, resolve);
    });

    const timer = setTimeout(() => {
      this.close();
      settle({
        status: "failed",
        error: `Nobody finished signing in within ${LOGIN_WINDOW_MS / 60_000} minutes.`,
      });
    }, LOGIN_WINDOW_MS);
    timer.unref();

    const pending: Pending = { url: authorize.toString(), server, settled, timer };
    this.pending = pending;
    this.logger?.debug?.(`familysearch: listening on ${redirect.host} for the sign-in redirect`);
    await this.openBrowser(pending.url);
    return pending;
  }

  private async exchange(code: string, verifier: string): Promise<void> {
    const url = new URL("/cis-web/oauth2/v3/token", this.config.identBaseUrl);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: this.config.appKey,
          code,
          redirect_uri: this.config.redirectUri,
          code_verifier: verifier,
        }).toString(),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new Error(
        `${url.host} is unreachable: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    const body = (await res.json().catch(() => undefined)) as
      | { access_token?: unknown; error?: unknown; error_description?: unknown }
      | undefined;
    if (!res.ok || typeof body?.access_token !== "string") {
      const why = body?.error_description ?? body?.error ?? `HTTP ${res.status}`;
      throw new Error(`FamilySearch refused the sign-in code: ${String(why)}`);
    }
    const now = this.now();
    this.session = { accessToken: body.access_token, obtainedAt: now, usedAt: now };
  }
}
