import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  PERSON_ID,
  toAncestry,
  toDescendancy,
  toPerson,
  toSearchHits,
} from "#/sources/familysearch/adapter";
import { ATOM_JSON, type FamilySearchClient } from "#/sources/familysearch/client";
import { FamilySearchApiError } from "#/sources/familysearch/errors";
import type { ToolContext } from "#/tools/index";
import { ArgumentError, wrap } from "#/tools/util";

// FamilySearch Family Tree, read-only: sign in, search, one person, a pedigree. These tools
// are registered only when FAMILYSEARCH_APP_KEY is set. What they return is FamilySearch's
// data under its Developer Agreement: it is not written to disk here, and
// genealogy_export_gedcom refuses familysearch refs.

/** A sign-in waits this long inside one call, under a 60 s client timeout. */
const LOGIN_WAIT_MS = 50_000;

const idArg = z
  .string()
  .regex(
    PERSON_ID,
    "A FamilySearch person id looks like KWCB-1ZX: letters and digits around a dash.",
  )
  .describe(
    'The person\'s FamilySearch id, e.g. "KWCB-1ZX": the `ref.id` of any familysearch_* answer, ' +
      "or the id shown under a name on familysearch.org.",
  );

const SEARCH_TERMS = {
  surname: "q.surname",
  givenName: "q.givenName",
  birthDate: "q.birthLikeDate",
  birthPlace: "q.birthLikePlace",
  deathDate: "q.deathLikeDate",
  deathPlace: "q.deathLikePlace",
  fatherGivenName: "q.fatherGivenName",
  fatherSurname: "q.fatherSurname",
  motherGivenName: "q.motherGivenName",
  motherSurname: "q.motherSurname",
  spouseGivenName: "q.spouseGivenName",
  spouseSurname: "q.spouseSurname",
} as const;

const term = (what: string) => z.string().min(1).optional().describe(what);
// The search refuses anything else with a 400 (seen on the beta 2026-12-21): no ranges, no month names.
const dateTerm = (what: string) =>
  z
    .string()
    .regex(/^\d{4}(-\d{2}(-\d{2})?)?$/, "A year (1870), a month (1870-11) or a day (1870-11-22).")
    .optional()
    .describe(what);

export const registerFamilySearchTools = (
  server: McpServer,
  client: FamilySearchClient,
  ctx: ToolContext,
): void => {
  const { config, auth } = client;

  server.registerTool(
    "familysearch_auth_login",
    {
      title: "FamilySearch: Sign In",
      description:
        "Sign in to FamilySearch (beta) through the browser: opens FamilySearch's own sign-in page " +
        "and waits up to 50 s for the person to finish. Answers `signed-in`, or `pending` with the " +
        "URL to open by hand: call again to keep waiting, the same sign-in is rejoined for 5 minutes. " +
        "Needed once per server run, and again after 60 minutes unused or 24 hours; every other " +
        "familysearch_* tool says so when it is. The session is kept in memory only.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () =>
      wrap(async () => {
        if (auth.accessToken()) return { status: "signed-in", ...auth.status() };
        const outcome = await auth.login(LOGIN_WAIT_MS);
        if (outcome.status === "failed") {
          throw new FamilySearchApiError(outcome.error, {
            status: 0,
            remedy:
              `Call familysearch_auth_login again. If FamilySearch's page shows a redirect error, ` +
              `${config.redirectUri} is not registered for this app key: ask FamilySearch developer ` +
              `support to add it, or set FAMILYSEARCH_REDIRECT_URI to one that is.`,
          });
        }
        return outcome.status === "pending"
          ? {
              ...outcome,
              next: "The person has not finished signing in. If no browser tab opened, give them the url; then call familysearch_auth_login again.",
            }
          : outcome;
      }),
  );

  server.registerTool(
    "familysearch_search_tree",
    {
      title: "FamilySearch: Search Family Tree",
      description:
        "Search FamilySearch Family Tree (beta: an old snapshot of the shared world tree) for a " +
        "person. Give a surname and whatever else is known; a date is one year or one ISO date, places " +
        "free text. Each hit is a brief with FamilySearch's `score`, and the parents and spouses the " +
        "hit came with, which is what tells homonyms apart. The search is fuzzy: it answers its " +
        "nearest people even when nobody matches, so read the scores. One request.",
      inputSchema: z.object({
        surname: term('Family name, e.g. "Louvignes".'),
        givenName: term('Given names, e.g. "Marie Germaine".'),
        sex: z.enum(["male", "female"]).optional().describe("Keep only people of this sex."),
        birthDate: dateTerm('Birth or baptism date: "1870", "1870-11" or "1870-11-22". No range.'),
        birthPlace: term('Birth or baptism place, e.g. "Albi, Tarn, France".'),
        deathDate: dateTerm("Death or burial date, in the same form."),
        deathPlace: term("Death or burial place."),
        fatherGivenName: term("The father's given names."),
        fatherSurname: term("The father's family name."),
        motherGivenName: term("The mother's given names."),
        motherSurname: term("The mother's maiden name."),
        spouseGivenName: term("A spouse's given names."),
        spouseSurname: term("A spouse's family name."),
        count: z.number().int().min(1).max(50).default(10).describe("Hits per page (1-50)."),
        offset: z
          .number()
          .int()
          .min(0)
          .max(4949)
          .default(0)
          .describe("Hits to skip, for the next page: offset + count stays under 5000."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      wrap(async () => {
        const query: Record<string, string | number> = {};
        for (const [arg, param] of Object.entries(SEARCH_TERMS)) {
          const value = args[arg as keyof typeof SEARCH_TERMS];
          if (value) query[param] = value;
        }
        if (Object.keys(query).length === 0) {
          throw new ArgumentError(
            "Nothing to search for.",
            "Pass at least a `surname` or a `givenName`; add a birth year or place to narrow it.",
          );
        }
        if (args.sex) query["q.sex"] = args.sex === "male" ? "Male" : "Female";
        const feed = await client.get(
          "/tree/search",
          { ...query, count: args.count, offset: args.offset },
          ATOM_JSON,
        );
        const { total, hits } = toSearchHits(config, feed);
        return { ...(total !== undefined ? { total } : {}), offset: args.offset, hits };
      }),
  );

  server.registerTool(
    "familysearch_get_person",
    {
      title: "FamilySearch: Get Person",
      description:
        "One person of FamilySearch Family Tree in full: names, every fact with its date and place, " +
        "parents, each spouse with the marriage and the children had together, and the sources " +
        "attached, on the fact they are tagged to or on the person. Leave `id` out for the signed-in " +
        "user's own person in the tree, the usual place to start. One request, one more for the " +
        "sources and one more without `id`.",
      inputSchema: z.object({
        id: idArg.optional(),
        sources: z
          .boolean()
          .default(true)
          .describe("Include the sources attached to the person. False makes a shorter answer."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ id, sources }) =>
      wrap(async () => {
        let pid = id;
        if (!pid) {
          // 303 to the user's own person; fetch follows it, and the document names who it is.
          const own = await client.get("/tree/current-person");
          const first = (own as { persons?: { id?: unknown }[] } | undefined)?.persons?.[0]?.id;
          if (typeof first !== "string") {
            throw new FamilySearchApiError("This account has no person in Family Tree.", {
              status: 404,
              remedy: "Pass an `id`, from familysearch_search_tree.",
            });
          }
          pid = first;
        }
        // Only a read with sources is cached (below), so a hit always answers either form.
        const cached = ctx.cache.get({ source: "familysearch", id: pid });
        if (cached && sources) return cached;
        const doc = await client.get(`/tree/persons/${pid}`, { relatives: true });
        // 204 (undefined) when nothing is attached.
        const attached = sources ? await client.get(`/tree/persons/${pid}/sources`) : undefined;
        // A merged person answers under the id that survived the merge.
        const survivor = (doc as { persons?: { id?: unknown }[] } | undefined)?.persons?.[0]?.id;
        const person =
          toPerson(config, doc, pid, attached ?? {}) ??
          (typeof survivor === "string"
            ? toPerson(config, doc, survivor, attached ?? {})
            : undefined);
        if (!person) {
          throw new FamilySearchApiError(`FamilySearch has no person ${pid}.`, {
            status: 404,
            remedy: "Check the id, or find the person with familysearch_search_tree.",
          });
        }
        if (sources) ctx.cache.put(person);
        return person;
      }),
  );

  server.registerTool(
    "familysearch_get_tree",
    {
      title: "FamilySearch: Get Pedigree",
      description:
        "A person's ancestors (up to 8 generations) and descendants (up to 4) from FamilySearch " +
        "Family Tree, as briefs. Ancestors carry `sosa`, their Ahnentafel number: the root is 1, " +
        "the father of n is 2n and the mother 2n+1, so every link can be read from the numbers. " +
        'Descendants carry `number`: "1.2" is the root\'s second child, "1.2-S" that child\'s ' +
        "spouse. One request per direction asked for.",
      inputSchema: z.object({
        id: idArg,
        ancestors: z
          .number()
          .int()
          .min(0)
          .max(8)
          .default(4)
          .describe(
            "Generations of ancestors (0-8; 0 skips them). 8 generations is up to 255 people.",
          ),
        descendants: z
          .number()
          .int()
          .min(0)
          .max(4)
          .default(0)
          .describe("Generations of descendants (0-4; 0 skips them)."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ id, ancestors, descendants }) =>
      wrap(async () => {
        if (ancestors === 0 && descendants === 0) {
          throw new ArgumentError(
            "Neither ancestors nor descendants were asked for.",
            "Pass `ancestors` (1-8) and/or `descendants` (1-4).",
          );
        }
        const up =
          ancestors > 0
            ? toAncestry(
                config,
                await client.get("/tree/ancestry", {
                  person: id,
                  generations: ancestors,
                  personDetails: true,
                }),
              )
            : undefined;
        const down =
          descendants > 0
            ? toDescendancy(
                config,
                await client.get("/tree/descendancy", {
                  person: id,
                  generations: descendants,
                  personDetails: true,
                }),
              )
            : undefined;
        return {
          ...(up?.root ? { root: up.root } : {}),
          ...(up ? { ancestors: up.ancestors } : {}),
          ...(down ? { descendants: down } : {}),
        };
      }),
  );
};
