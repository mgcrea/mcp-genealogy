import { createServer } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "#/config";
import { fromFormal } from "#/sources/familysearch/adapter";
import { pkceChallenge } from "#/sources/familysearch/auth";
import { connect, type FetchLike } from "#test/helpers";

// NOT captured responses, unlike the Geneanet fixtures: a capture holds API data the key's
// agreement forbids copying out, and this repo is public. The person is the sample on
// FamilySearch's own read-person guide (developers.familysearch.org/main/docs/read-person);
// the relatives, relationships and sources around it are hand-built, and their shapes were
// matched against live beta answers on 2026-12-21 (the spec's FamilySearch section lists what
// was seen). One difference is kept for brevity: here the sources ride in the person document,
// where the API sends them in a second one of the same shape (/tree/persons/{id}/sources).

type Rec = Record<string, unknown>;

const GX = "http://gedcomx.org/";

const person = (
  id: string,
  given: string,
  surname: string,
  male: boolean,
  extra: Rec = {},
): Rec => ({
  id,
  living: false,
  gender: { type: `${GX}${male ? "Male" : "Female"}` },
  names: [
    {
      type: `${GX}BirthName`,
      preferred: true,
      nameForms: [
        {
          fullText: `${given} ${surname}`,
          parts: [
            { type: `${GX}Given`, value: given },
            { type: `${GX}Surname`, value: surname },
          ],
        },
      ],
    },
  ],
  display: { name: `${given} ${surname}`, gender: male ? "Male" : "Female" },
  ...extra,
});

const ALEX = person("PPPJ-MYZ", "Alex", "Aleksandrova", true, {
  facts: [
    {
      type: `${GX}Birth`,
      date: { original: "3 Apr 1836", formal: "+1836-04-03" },
      place: { original: "Moscow, Russia" },
    },
    { type: `${GX}Death`, date: { original: "about 1901", formal: "A+1901" } },
    { type: `${GX}Occupation`, value: "Clockmaker" },
  ],
  sources: [{ description: "#S1", tags: [{ resource: `${GX}Birth` }] }, { description: "#S2" }],
  display: {
    name: "Alex Aleksandrova",
    gender: "Male",
    lifespan: "1836 - 1901",
    birthDate: "3 Apr 1836",
    birthPlace: "Moscow, Russia",
    ascendancyNumber: "1",
  },
});
const FATHER = person("PPPJ-FAT", "Ivan", "Aleksandrov", true, {
  display: { name: "Ivan Aleksandrov", birthDate: "1801", ascendancyNumber: "2" },
});
const MOTHER = person("PPPJ-MOT", "Olga", "Petrova", false, {
  display: { name: "Olga Petrova", ascendancyNumber: "3" },
});
const WIFE = person("PPPJ-WIF", "Anna", "Smirnova", false);
const CHILD = person("PPPJ-CHI", "Pyotr", "Aleksandrov", true);

const PERSON_DOC = {
  persons: [ALEX, FATHER, MOTHER, WIFE, CHILD],
  relationships: [
    {
      type: `${GX}Couple`,
      person1: { resource: "#PPPJ-MYZ", resourceId: "PPPJ-MYZ" },
      person2: { resource: "#PPPJ-WIF", resourceId: "PPPJ-WIF" },
      facts: [{ type: `${GX}Marriage`, date: { original: "1860", formal: "+1860" } }],
    },
  ],
  childAndParentsRelationships: [
    {
      parent1: { resourceId: "PPPJ-FAT" },
      parent2: { resourceId: "PPPJ-MOT" },
      child: { resourceId: "PPPJ-MYZ" },
    },
    {
      parent1: { resourceId: "PPPJ-MYZ" },
      parent2: { resourceId: "PPPJ-WIF" },
      child: { resourceId: "PPPJ-CHI" },
    },
  ],
  sourceDescriptions: [
    {
      id: "S1",
      about: "https://example.org/register/1836",
      titles: [{ value: "Moscow baptisms, 1836" }],
      citations: [{ value: "Register 12, entry 44" }],
    },
    { id: "S2", titles: [{ value: "Family bible" }] },
  ],
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

type Harness = Awaited<ReturnType<typeof connect>>;
let open: Harness | undefined;
afterEach(() => {
  open?.familysearch?.auth.close();
  open = undefined;
});

/**
 * A server with a FamilySearch key, and a browser that signs in at once: it follows the
 * authorization URL's redirect_uri with the code "the-code", as FamilySearch's page would.
 */
const signedIn = async (api: FetchLike, browser?: (authorize: URL) => Promise<unknown>) => {
  const redirectUri = `http://127.0.0.1:${await freePort()}/familysearch-auth`;
  const seen: { authorize?: URL; token?: URLSearchParams } = {};
  const h = await connect(
    { FAMILYSEARCH_APP_KEY: "test-key", FAMILYSEARCH_REDIRECT_URI: redirectUri },
    async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname === "/cis-web/oauth2/v3/token") {
        seen.token = new URLSearchParams(String((init as RequestInit).body));
        return json({ access_token: "the-token", token_type: "Bearer" });
      }
      return api(url, init);
    },
    {
      openBrowser: async (url) => {
        seen.authorize = new URL(url);
        if (browser) return void (await browser(seen.authorize));
        const state = seen.authorize.searchParams.get("state");
        // Not awaited: the listener answers only once the code is exchanged.
        void fetch(`${redirectUri}?code=the-code&state=${state}`);
      },
    },
  );
  open = h;
  return { h, seen, redirectUri };
};

describe("configuration", () => {
  it("registers no familysearch tool without an app key", async () => {
    const names = await (await connect({})).toolNames();
    expect(names.filter((n) => n.startsWith("familysearch_"))).toEqual([]);
  });

  it("registers the four tools with one, beta hosts by default", async () => {
    const h = await connect({ FAMILYSEARCH_APP_KEY: "test-key" });
    expect((await h.toolNames()).filter((n) => n.startsWith("familysearch_"))).toEqual([
      "familysearch_auth_login",
      "familysearch_get_person",
      "familysearch_get_tree",
      "familysearch_search_tree",
    ]);
    expect(loadConfig({ FAMILYSEARCH_APP_KEY: "k" }).familysearch).toMatchObject({
      identBaseUrl: "https://identbeta.familysearch.org",
      apiBaseUrl: "https://apibeta.familysearch.org",
    });
  });

  it("keeps the sign-in off any redirect it could not listen on", () => {
    const config = loadConfig({
      FAMILYSEARCH_APP_KEY: "k",
      FAMILYSEARCH_REDIRECT_URI: "https://example.org/callback",
    });
    expect(config.familysearch?.redirectUri).toBe("http://127.0.0.1:57938/familysearch-auth");
    expect(config.adjusted.join(" ")).toContain("FAMILYSEARCH_REDIRECT_URI");
  });

  it("never shows the key or the token in the status", async () => {
    const { h } = await signedIn(async () => json({}));
    await h.call("familysearch_auth_login");
    const text = JSON.stringify(await h.call("genealogy_status"));
    expect(text).toContain('"signedIn":true');
    expect(text).not.toContain("test-key");
    expect(text).not.toContain("the-token");
  });
});

describe("familysearch_auth_login", () => {
  it("signs in with PKCE through the loopback redirect", async () => {
    const { h, seen, redirectUri } = await signedIn(async () => json({}));
    expect(await h.call("familysearch_auth_login")).toMatchObject({ status: "signed-in" });

    const q = seen.authorize!.searchParams;
    expect(seen.authorize!.origin).toBe("https://identbeta.familysearch.org");
    expect(q.get("response_type")).toBe("code");
    expect(q.get("client_id")).toBe("test-key");
    expect(q.get("redirect_uri")).toBe(redirectUri);
    expect(q.get("code_challenge_method")).toBe("S256");
    // The verifier sent with the code is the one whose hash went to the browser.
    expect(seen.token!.get("code")).toBe("the-code");
    expect(seen.token!.get("grant_type")).toBe("authorization_code");
    expect(seen.token!.has("client_secret")).toBe(false);
    expect(pkceChallenge(seen.token!.get("code_verifier")!)).toBe(q.get("code_challenge"));
  });

  it("ignores a redirect that does not carry this sign-in's state", async () => {
    let forged: Response | undefined;
    const { h, redirectUri } = await signedIn(
      async () => json({}),
      async (authorize) => {
        forged = await fetch(`${redirectUri}?code=stolen&state=not-the-state`);
        void fetch(`${redirectUri}?code=the-code&state=${authorize.searchParams.get("state")}`);
      },
    );
    expect(await h.call("familysearch_auth_login")).toMatchObject({ status: "signed-in" });
    expect(forged?.status).toBe(404);
  });

  it("reports what FamilySearch refused, with the redirect to register", async () => {
    const { h, redirectUri } = await signedIn(
      async () => json({}),
      async (authorize) => {
        const state = authorize.searchParams.get("state");
        void fetch(`${redirectUri}?error=access_denied&state=${state}`);
      },
    );
    const res = await h.call("familysearch_auth_login");
    expect(res.isToolError).toBe(true);
    expect(res.error).toContain("access_denied");
    expect(res.remedy).toContain(redirectUri);
  });
});

describe("reading", () => {
  it("asks to sign in before any request", async () => {
    const h = await connect({ FAMILYSEARCH_APP_KEY: "test-key" });
    const res = await h.call("familysearch_get_person", { id: "PPPJ-MYZ" });
    expect(res.isToolError).toBe(true);
    expect(res.remedy).toContain("familysearch_auth_login");
    expect(h.calls()).toEqual([]);
  });

  it("reads a person with parents, family and sources", async () => {
    const { h } = await signedIn(async () => json(PERSON_DOC));
    await h.call("familysearch_auth_login");
    const p = await h.call("familysearch_get_person", { id: "PPPJ-MYZ" });

    const calls = h.calls().slice(-2);
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET"]);
    expect(calls.map((c) => c.url.href)).toEqual([
      "https://apibeta.familysearch.org/platform/tree/persons/PPPJ-MYZ?relatives=true",
      "https://apibeta.familysearch.org/platform/tree/persons/PPPJ-MYZ/sources",
    ]);
    expect(p).toMatchObject({
      ref: {
        source: "familysearch",
        id: "PPPJ-MYZ",
        url: "https://beta.familysearch.org/ark:/61903/4:1:PPPJ-MYZ",
      },
      name: "Alex Aleksandrova",
      given: "Alex",
      surname: "Aleksandrova",
      sex: "male",
      occupation: "Clockmaker",
      detail: "full",
    });
    const events = p.events as Rec[];
    expect(events[0]).toEqual({
      type: "birth",
      date: { date: "1836-04-03" },
      place: { name: "Moscow", raw: "Moscow, Russia" },
      citations: [
        {
          source: "familysearch",
          url: "https://example.org/register/1836",
          title: "Moscow baptisms, 1836",
          text: "Register 12, entry 44",
        },
      ],
    });
    expect(events[1]).toEqual({ type: "death", date: { date: "1901", qualifier: "about" } });
    // The untagged source stays on the person.
    expect(p.citations).toEqual([{ source: "familysearch", title: "Family bible" }]);
    expect((p.parents as Rec[]).map((b) => b.name)).toEqual(["Ivan Aleksandrov", "Olga Petrova"]);
    expect(p.families).toMatchObject([
      {
        spouse: { name: "Anna Smirnova", sex: "female" },
        events: [{ type: "marriage", date: { date: "1860" } }],
        children: [{ name: "Pyotr Aleksandrov" }],
      },
    ]);
  });

  it("drops the session on a 401 and says to sign in again", async () => {
    const { h } = await signedIn(async () => json({}, 401));
    await h.call("familysearch_auth_login");
    const res = await h.call("familysearch_get_person", { id: "PPPJ-MYZ" });
    expect(res.isToolError).toBe(true);
    expect(res.remedy).toContain("familysearch_auth_login");
    expect(h.familysearch?.auth.status().signedIn).toBe(false);
  });

  it("waits out a 429 as Retry-After says, then answers", async () => {
    let n = 0;
    const { h } = await signedIn(async () =>
      (n += 1) === 1 ? json({}, 429, { "Retry-After": "1" }) : json(PERSON_DOC),
    );
    await h.call("familysearch_auth_login");
    expect(await h.call("familysearch_get_person", { id: "PPPJ-MYZ" })).toMatchObject({
      name: "Alex Aleksandrova",
    });
  });

  it("numbers ancestors by Ahnentafel", async () => {
    const { h } = await signedIn(async () => json({ persons: [MOTHER, ALEX, FATHER] }));
    await h.call("familysearch_auth_login");
    const tree = await h.call("familysearch_get_tree", { id: "PPPJ-MYZ", ancestors: 2 });
    expect(h.calls().at(-1)!.url.search).toBe("?person=PPPJ-MYZ&generations=2&personDetails=true");
    expect(tree.root).toMatchObject({ name: "Alex Aleksandrova", born: "1836-04-03" });
    expect(tree.ancestors).toMatchObject([
      { sosa: 2, generation: 1, name: "Ivan Aleksandrov", born: "1801" },
      { sosa: 3, generation: 1, name: "Olga Petrova" },
    ]);
  });

  it("searches with FamilySearch's q. terms and reads the feed", async () => {
    const { h } = await signedIn(async () =>
      json({
        results: 1,
        entries: [
          {
            id: "PPPJ-MYZ",
            score: 4.5,
            content: {
              gedcomx: {
                persons: [ALEX, FATHER],
                relationships: [
                  {
                    type: `${GX}ParentChild`,
                    person1: { resourceId: "PPPJ-FAT" },
                    person2: { resourceId: "PPPJ-MYZ" },
                  },
                ],
              },
            },
          },
        ],
      }),
    );
    await h.call("familysearch_auth_login");
    const res = await h.call("familysearch_search_tree", {
      surname: "Aleksandrova",
      birthDate: "1836",
      sex: "male",
    });
    const sent = h.calls().at(-1)!.url.searchParams;
    expect(Object.fromEntries(sent)).toEqual({
      "q.surname": "Aleksandrova",
      "q.birthLikeDate": "1836",
      "q.sex": "Male",
      count: "10",
      offset: "0",
    });
    expect(res).toMatchObject({
      total: 1,
      hits: [{ name: "Alex Aleksandrova", score: 4.5, parents: [{ name: "Ivan Aleksandrov" }] }],
    });
  });

  it("answers an empty search (204) with no hits", async () => {
    const { h } = await signedIn(async () => new Response(null, { status: 204 }));
    await h.call("familysearch_auth_login");
    expect(await h.call("familysearch_search_tree", { surname: "Nobody" })).toMatchObject({
      hits: [],
    });
  });

  it("is refused by the GEDCOM export", async () => {
    const h = await connect({ FAMILYSEARCH_APP_KEY: "test-key" });
    const res = await h.call("genealogy_export_gedcom", {
      people: [{ source: "familysearch", id: "PPPJ-MYZ" }],
    });
    expect(res.isToolError).toBe(true);
    expect(res.error).toContain("Developer Agreement");
    expect(h.calls()).toEqual([]);
  });
});

describe("GEDCOM X formal dates", () => {
  it.each([
    ["+1836", { date: "1836" }],
    ["+1836-04", { date: "1836-04" }],
    ["+1836-04-03", { date: "1836-04-03" }],
    ["+1836-04-03T10:00:00Z", { date: "1836-04-03" }],
    ["A+1836", { date: "1836", qualifier: "about" }],
    ["+1830/+1840", { date: "1830", qualifier: "between", dateTo: "1840" }],
    ["/+1840", { date: "1840", qualifier: "before" }],
    ["+1830/", { date: "1830", qualifier: "after" }],
  ])("reads %s", (formal, expected) => {
    expect(fromFormal(formal)).toEqual(expected);
  });

  it.each(["R3/+1836/P1Y", "-0044", "1836", "+1830/P10Y", ""])(
    "leaves %j to the original wording",
    (formal) => {
      expect(fromFormal(formal)).toBeUndefined();
    },
  );
});
