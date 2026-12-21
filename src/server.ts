import { McpServer } from "@modelcontextprotocol/server";

import { BUILD_INFO } from "#/build-info";
import { PersonCache } from "#/cache";
import type { Config } from "#/config";
import type { Logger } from "#/log";
import { FamilySearchAuth } from "#/sources/familysearch/auth";
import { FamilySearchClient } from "#/sources/familysearch/client";
import { GeneanetClient } from "#/sources/geneanet/geneanet";
import { registerTools } from "#/tools/index";

export const SERVER_NAME = BUILD_INFO.name;
export const SERVER_VERSION = BUILD_INFO.version;

export type CreateServerOptions = {
  config: Config;
  fetch?: typeof fetch;
  logger?: Logger;
  /** Override the request pacing (tests pass a no-op). */
  gate?: () => Promise<void>;
  /** The clock request deadlines are read on (tests pass a fake). Defaults to Date.now. */
  now?: () => number;
  /** Plays the browser of a FamilySearch sign-in (tests). Defaults to opening the system one. */
  openBrowser?: (url: string) => Promise<void>;
};

export type CreatedServer = {
  server: McpServer;
  client: GeneanetClient;
  /** People fetched so far, shared by every tool of this server. */
  cache: PersonCache;
  /** Present when FAMILYSEARCH_APP_KEY is set. */
  familysearch?: FamilySearchClient;
};

export const createServer = (opts: CreateServerOptions): CreatedServer => {
  const { config } = opts;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  const client = new GeneanetClient({
    treeBaseUrl: config.treeBaseUrl,
    siteBaseUrl: config.siteBaseUrl,
    lang: config.lang,
    minIntervalMs: config.minIntervalMs,
    maxRetries: config.maxRetries,
    timeoutMs: config.timeoutMs,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
    ...(opts.gate ? { gate: opts.gate } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });

  const cache = new PersonCache();
  const shared = {
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
  };
  const familysearch = config.familysearch
    ? new FamilySearchClient({
        config: config.familysearch,
        auth: new FamilySearchAuth({
          config: config.familysearch,
          ...shared,
          ...(opts.now ? { now: opts.now } : {}),
          ...(opts.openBrowser ? { openBrowser: opts.openBrowser } : {}),
        }),
        ...shared,
        ...(opts.gate ? { sleep: opts.gate } : {}),
      })
    : undefined;

  registerTools(server, client, { config, cache }, familysearch);
  return { server, client, cache, ...(familysearch ? { familysearch } : {}) };
};
