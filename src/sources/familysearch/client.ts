// The FamilySearch platform API (developers.familysearch.org, read 2026-12-19): JSON over
// GET with a bearer token. Read-only here: nothing in this file sends anything but a GET.
//
// Throttling is per user and announced by 429 with Retry-After, which is honoured (capped)
// for a couple of tries. A 401 means the session ended; the token is dropped so the next
// call says "sign in" without another round trip.

import type { FamilySearchConfig } from "#/config";
import type { Logger } from "#/log";
import type { FamilySearchAuth } from "#/sources/familysearch/auth";
import { FamilySearchApiError, NotSignedInError } from "#/sources/familysearch/errors";

export const GEDCOMX_JSON = "application/x-fs-v1+json";
/** The search answers an Atom feed; the x-fs types are not offered there. */
export const ATOM_JSON = "application/x-gedcomx-atom+json";

const TIMEOUT_MS = 20_000;
const MAX_RETRIES = 2;
/** Capped so a long Retry-After cannot outlive the MCP client's own call timeout. */
const MAX_RETRY_AFTER_MS = 15_000;

export type FamilySearchClientOptions = {
  config: FamilySearchConfig;
  auth: FamilySearchAuth;
  fetch?: typeof fetch;
  logger?: Logger;
  sleep?: (ms: number) => Promise<void>;
};

type Query = Record<string, string | number | boolean | undefined>;

export class FamilySearchClient {
  readonly config: FamilySearchConfig;
  readonly auth: FamilySearchAuth;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: Logger | undefined;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: FamilySearchClientOptions) {
    this.config = opts.config;
    this.auth = opts.auth;
    this.fetchImpl = opts.fetch ?? fetch;
    this.logger = opts.logger;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** GET a platform resource as JSON. `undefined` is FamilySearch's 204: nothing there. */
  async get(path: string, query: Query = {}, accept: string = GEDCOMX_JSON): Promise<unknown> {
    const url = new URL(`/platform${path}`, this.config.apiBaseUrl);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
    }
    for (let attempt = 0; ; attempt += 1) {
      const token = this.auth.accessToken();
      if (!token) throw new NotSignedInError();
      this.logger?.debug?.(`GET ${url.host}${url.pathname} (attempt ${attempt + 1})`);
      let res: Response;
      let text: string;
      try {
        res = await this.fetchImpl(url, {
          headers: { accept, authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        text = await res.text();
      } catch (err) {
        const timedOut =
          err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        throw new FamilySearchApiError(
          timedOut
            ? `${url.host} did not answer within ${TIMEOUT_MS} ms`
            : `${url.host} is unreachable: ${err instanceof Error ? err.message : String(err)}`,
          {
            status: 0,
            remedy:
              "Try again in a minute; genealogy_status with check: true tells a one-off from an outage.",
          },
        );
      }
      this.auth.touch();

      if ((res.status === 429 || res.status === 503) && attempt < MAX_RETRIES) {
        const seconds = Number(res.headers.get("Retry-After"));
        const delay = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 2000;
        if (delay <= MAX_RETRY_AFTER_MS) {
          this.logger?.warn?.(`familysearch: HTTP ${res.status}, retrying in ${delay}ms`);
          await this.sleep(delay);
          continue;
        }
      }
      if (res.status === 204) return undefined;
      if (res.status === 401) {
        this.auth.invalidate();
        throw new NotSignedInError("FamilySearch no longer accepts this session.");
      }
      if (!res.ok) throw this.failure(res, text, url);
      try {
        return text ? (JSON.parse(text) as unknown) : undefined;
      } catch {
        throw new FamilySearchApiError(`${url.host} answered something that is not JSON.`, {
          status: res.status,
          errors: text.slice(0, 300),
        });
      }
    }
  }

  private failure(res: Response, text: string, url: URL): FamilySearchApiError {
    // FamilySearch explains itself in Warning headers and, sometimes, an `errors` array.
    const warning = res.headers.get("Warning") ?? undefined;
    let errors: unknown;
    try {
      errors = (JSON.parse(text) as { errors?: unknown }).errors;
    } catch {
      errors = text ? text.slice(0, 300) : undefined;
    }
    const remedy: Record<number, string> = {
      403: "This account or app key may not read that resource.",
      404: "Check the person id (like KWCB-1ZX): take it from a familysearch_* answer.",
      410: "That person was deleted from Family Tree.",
      429: "FamilySearch is throttling this account; wait a minute before the next call.",
    };
    return new FamilySearchApiError(
      `FamilySearch answered HTTP ${res.status} for ${url.pathname}${warning ? `: ${warning}` : ""}`,
      {
        status: res.status,
        ...(remedy[res.status] ? { remedy: remedy[res.status] } : {}),
        ...(errors !== undefined ? { errors } : {}),
      },
    );
  }
}
