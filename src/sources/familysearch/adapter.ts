// FamilySearch's GEDCOM X JSON into the shared shape. Everything is read defensively: the
// documents are large, optional almost everywhere, and the API is free to add to them.
//
// Dates come twice: `original`, as a contributor typed it, and `formal`, GEDCOM X's own
// notation ("+1836-04-03", "A+1836", "+1830/+1840"), present once FamilySearch standardised
// the date. Only `formal` is parsed; without it the original wording is kept as `text`.

import type { FamilySearchConfig } from "#/config";
import type { Brief, Citation, DateValue, Event, Person, Place, Ref } from "#/schema/types";
import { shortDate } from "#/sources/geneanet/dates";

type Rec = Record<string, unknown>;

const rec = (v: unknown): Rec | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Rec) : undefined;
const list = (v: unknown): Rec[] =>
  Array.isArray(v) ? v.flatMap((x) => (rec(x) ? [x as Rec] : [])) : [];
const str = (v: unknown): string | undefined => {
  const t = typeof v === "string" ? v.trim() : "";
  return t ? t : undefined;
};

/** Drop undefined and empty values, as every answer of this server does. */
const compact = <T extends object>(o: T): T =>
  Object.fromEntries(
    Object.entries(o).filter(
      ([, v]) => v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0),
    ),
  ) as T;

/** A person id as FamilySearch writes them: KWCB-1ZX. */
export const PERSON_ID = /^[A-Z0-9]{2,8}-[A-Z0-9]{2,8}$/;

/** The id a resource reference names: {resourceId}, or the tail of "#ID" or of a URL. */
const refId = (v: unknown): string | undefined => {
  const r = rec(v);
  if (!r) return undefined;
  const id = str(r.resourceId);
  if (id) return id;
  const resource = str(r.resource);
  return resource ? resource.split(/[#/]/).pop()?.split("?")[0] || undefined : undefined;
};

export const personRef = (config: FamilySearchConfig, id: string): Ref => ({
  source: "familysearch",
  id,
  // The ARK is the one page address FamilySearch promises to keep.
  url: `${config.webBaseUrl}/ark:/61903/4:1:${id}`,
});

// ── Dates ────────────────────────────────────────────────────────────────────

const SIMPLE = /^\+(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T[\d:.Z+-]*)?)?)?$/;

const simple = (formal: string): string | undefined => {
  const m = SIMPLE.exec(formal);
  if (!m) return undefined;
  return [m[1], m[2], m[3]].filter(Boolean).join("-");
};

/** GEDCOM X formal dates: a simple date, an approximate one (A), or a closed or open range. */
export const fromFormal = (formal: string | undefined): DateValue | undefined => {
  if (!formal) return undefined;
  const approximate = formal.startsWith("A");
  const body = approximate ? formal.slice(1) : formal;
  if (!body.includes("/")) {
    const date = simple(body);
    return date ? { date, ...(approximate ? { qualifier: "about" as const } : {}) } : undefined;
  }
  const [from, to, ...rest] = body.split("/");
  if (rest.length > 0) return undefined;
  const start = from ? simple(from) : undefined;
  const end = to ? simple(to) : undefined;
  if (from && !start) return undefined;
  if (to && !end) return undefined;
  if (start && end) return { date: start, qualifier: "between", dateTo: end };
  if (start) return { date: start, qualifier: "after" };
  if (end) return { date: end, qualifier: "before" };
  return undefined;
};

const toDate = (v: unknown): DateValue | undefined => {
  const d = rec(v);
  if (!d) return undefined;
  const original = str(d.original);
  return fromFormal(str(d.formal)) ?? (original ? { text: original } : undefined);
};

/** Places stay as written: the first part is the name, the whole string is `raw`. */
const toPlace = (v: unknown): Place | undefined => {
  const original = str(rec(v)?.original);
  if (!original) return undefined;
  const name = original.split(",")[0]!.trim() || original;
  return name === original ? { name } : { name, raw: original };
};

// ── Facts ────────────────────────────────────────────────────────────────────

const GEDCOMX = "http://gedcomx.org/";
const EVENT_TYPES: Record<string, string> = {
  Birth: "birth",
  Christening: "baptism",
  Baptism: "baptism",
  Death: "death",
  Burial: "burial",
  Marriage: "marriage",
  Occupation: "occupation",
};

/** "http://gedcomx.org/Birth" → "birth"; a custom "data:,Some+Fact" keeps its own words. */
const eventType = (type: string | undefined): string => {
  if (!type) return "event";
  if (type.startsWith("data:,")) {
    try {
      return decodeURIComponent(type.slice(6).replace(/\+/g, " "));
    } catch {
      return type.slice(6);
    }
  }
  const tail = type.startsWith(GEDCOMX)
    ? type.slice(GEDCOMX.length)
    : (type.split("/").pop() ?? type);
  return EVENT_TYPES[tail] ?? tail.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
};

const toEvent = (fact: Rec): Event =>
  compact({
    type: eventType(str(fact.type)),
    date: toDate(fact.date),
    place: toPlace(fact.place),
    note: str(fact.value),
  });

const SEX: Record<string, Brief["sex"]> = {
  "http://gedcomx.org/Male": "male",
  "http://gedcomx.org/Female": "female",
};

const names = (p: Rec): { name: string; given?: string; surname?: string; aliases: string[] } => {
  const all = list(p.names);
  const preferred = all.find((n) => n.preferred === true) ?? all[0];
  const form = list(preferred?.nameForms)[0];
  const part = (kind: string): string | undefined =>
    str(list(form?.parts).find((x) => x.type === `${GEDCOMX}${kind}`)?.value);
  const full = (n: Rec | undefined): string | undefined => str(list(n?.nameForms)[0]?.fullText);
  const name = full(preferred) ?? str(rec(p.display)?.name) ?? "?";
  const aliases = all.flatMap((n) => {
    const other = n === preferred ? undefined : full(n);
    return other && other !== name ? [other] : [];
  });
  return compact({ name, given: part("Given"), surname: part("Surname"), aliases });
};

const factOf = (p: Rec, kind: string): Rec | undefined =>
  list(p.facts).find((f) => f.type === `${GEDCOMX}${kind}`);

/** A person as a link: from their facts when the document carries them, else from `display`. */
export const toBrief = (config: FamilySearchConfig, p: Rec): Brief => {
  const display = rec(p.display) ?? {};
  const birth = factOf(p, "Birth") ?? factOf(p, "Christening");
  const death = factOf(p, "Death") ?? factOf(p, "Burial");
  return compact({
    ref: personRef(config, str(p.id) ?? "?"),
    name: names(p).name,
    sex: SEX[str(rec(p.gender)?.type) ?? ""],
    born: shortDate(toDate(birth?.date)) ?? str(display.birthDate),
    bornAt: str(rec(birth?.place)?.original) ?? str(display.birthPlace),
    died: shortDate(toDate(death?.date)) ?? str(display.deathDate),
    diedAt: str(rec(death?.place)?.original) ?? str(display.deathPlace),
  });
};

// ── A person with their relatives and sources ────────────────────────────────

const toCitation = (description: Rec): Citation =>
  compact({
    source: "familysearch" as const,
    url: str(description.about),
    title: str(list(description.titles)[0]?.value),
    text: str(list(description.citations)[0]?.value),
  });

type Family = NonNullable<Person["families"]>[number];

/**
 * The person `id` of a `/tree/persons/{id}?relatives` document. Parents and children come
 * from `childAndParentsRelationships`, FamilySearch's own three-way link, with the plain
 * ParentChild relationships as a fallback; spouses and marriages from the Couples.
 *
 * The attached sources are a second document, `/tree/persons/{id}/sources` (`sourcesDoc`).
 * The person read's own `sourceDescriptions` flag is not that: seen on the beta 2026-12-21, it
 * describes the people and the tree of the answer (`sd_person_…`, `sd_tree_…`), not sources.
 */
export const toPerson = (
  config: FamilySearchConfig,
  doc: unknown,
  id: string,
  sourcesDoc?: unknown,
): Person | undefined => {
  const d = rec(doc) ?? {};
  const persons = new Map<string, Rec>();
  for (const p of list(d.persons)) {
    const pid = str(p.id);
    if (pid) persons.set(pid, p);
  }
  const p = persons.get(id);
  if (!p) return undefined;
  const brief = (pid: string): Brief => {
    const other = persons.get(pid);
    return other ? toBrief(config, other) : { ref: personRef(config, pid), name: "?" };
  };

  const events: Event[] = [];
  let occupation: string | undefined;
  const eventsByType = new Map<string, Event[]>();
  for (const fact of list(p.facts)) {
    const type = str(fact.type) ?? "";
    if (type === `${GEDCOMX}Occupation` && !occupation) occupation = str(fact.value);
    const event = toEvent(fact);
    events.push(event);
    eventsByType.set(type, [...(eventsByType.get(type) ?? []), event]);
  }

  // Sources: onto the events their tags name, else onto the person.
  const sd = rec(sourcesDoc) ?? d;
  const descriptions = new Map<string, Rec>();
  for (const s of list(sd.sourceDescriptions)) {
    const sid = str(s.id);
    if (sid) descriptions.set(sid, s);
  }
  const sourced = list(sd.persons).find((other) => str(other.id) === id) ?? list(sd.persons)[0];
  const citations: Citation[] = [];
  for (const source of list(sourced?.sources)) {
    const description = descriptions.get(
      str(source.descriptionId) ?? refId({ resource: source.description }) ?? "",
    );
    if (!description) continue;
    const citation = toCitation(description);
    const tagged = list(source.tags).flatMap((t) => eventsByType.get(str(t.resource) ?? "") ?? []);
    if (tagged.length === 0) citations.push(citation);
    for (const event of tagged) event.citations = [...(event.citations ?? []), citation];
  }

  const parents: string[] = [];
  const families = new Map<string, Family>();
  const familyWith = (spouse: string | undefined): Family => {
    const key = spouse ?? "";
    let family = families.get(key);
    if (!family) {
      family = { ...(spouse ? { spouse: brief(spouse) } : {}), events: [], children: [] };
      families.set(key, family);
    }
    return family;
  };
  const addParent = (pid: string | undefined): void => {
    if (pid && pid !== id && !parents.includes(pid)) parents.push(pid);
  };
  const addChild = (family: Family, pid: string): void => {
    if (!family.children!.some((c) => c.ref.id === pid)) family.children!.push(brief(pid));
  };

  for (const r of list(d.relationships)) {
    if (r.type !== `${GEDCOMX}Couple`) continue;
    const a = refId(r.person1);
    const b = refId(r.person2);
    if (a !== id && b !== id) continue;
    const family = familyWith(a === id ? b : a);
    for (const fact of list(r.facts)) family.events.push(toEvent(fact));
  }
  const threeWay = list(d.childAndParentsRelationships);
  for (const r of threeWay) {
    const child = refId(r.child);
    const one = refId(r.parent1);
    const two = refId(r.parent2);
    if (child === id) {
      addParent(one);
      addParent(two);
    } else if (child && (one === id || two === id)) {
      addChild(familyWith(one === id ? two : one), child);
    }
  }
  if (threeWay.length === 0) {
    for (const r of list(d.relationships)) {
      if (r.type !== `${GEDCOMX}ParentChild`) continue;
      const parent = refId(r.person1);
      const child = refId(r.person2);
      if (child === id) addParent(parent);
      else if (parent === id && child) addChild(familyWith(undefined), child);
    }
  }

  const { name, given, surname, aliases } = names(p);
  return compact({
    ref: personRef(config, id),
    name,
    given,
    surname,
    sex: SEX[str(rec(p.gender)?.type) ?? ""],
    aliases,
    occupation,
    events,
    parents: parents.map(brief),
    families: [...families.values()].map((f) => compact(f) as Family),
    citations,
    // FamilySearch shows a living person only to whoever added them: say so, since it
    // tells the reader this record is the signed-in user's own and nobody else's.
    ...(p.living === true ? { deathStatus: "living" } : {}),
    detail: "full" as const,
  }) as Person;
};

// ── Pedigrees ────────────────────────────────────────────────────────────────

/**
 * `/tree/ancestry`: each person carries an Ahnentafel number in `display.ascendancyNumber`
 * (1 is the root, n's father is 2n and mother 2n+1), so the links need not be spelled out.
 */
export const toAncestry = (
  config: FamilySearchConfig,
  doc: unknown,
): { root?: Brief; ancestors: (Brief & { sosa: number; generation: number })[] } => {
  let root: Brief | undefined;
  const ancestors: (Brief & { sosa: number; generation: number })[] = [];
  for (const p of list(rec(doc)?.persons)) {
    const number = str(rec(p.display)?.ascendancyNumber);
    if (!number || !/^\d+$/.test(number)) continue; // "1-S" is the root's spouse
    const sosa = Number(number);
    if (sosa === 1) root = toBrief(config, p);
    else ancestors.push({ sosa, generation: Math.floor(Math.log2(sosa)), ...toBrief(config, p) });
  }
  ancestors.sort((a, b) => a.sosa - b.sosa);
  return { ...(root ? { root } : {}), ancestors };
};

/**
 * `/tree/descendancy`: `display.descendancyNumber` is d'Aboville's ("1" the root, "1.2" their
 * second child), with "-S" marking the spouse of the person so numbered.
 */
export const toDescendancy = (
  config: FamilySearchConfig,
  doc: unknown,
): (Brief & { number: string })[] => {
  const out: (Brief & { number: string })[] = [];
  for (const p of list(rec(doc)?.persons)) {
    const number = str(rec(p.display)?.descendancyNumber);
    if (!number || number === "1") continue;
    out.push({ number, ...toBrief(config, p) });
  }
  return out.toSorted((a, b) => a.number.localeCompare(b.number, "en", { numeric: true }));
};

// ── Search ───────────────────────────────────────────────────────────────────

export type SearchHit = Brief & { score?: number; parents?: Brief[]; spouses?: Brief[] };

/** `/tree/search`: an Atom feed whose entries each hold a small GEDCOM X document. */
export const toSearchHits = (
  config: FamilySearchConfig,
  feed: unknown,
): { total?: number; hits: SearchHit[] } => {
  const f = rec(feed) ?? {};
  const hits: SearchHit[] = [];
  for (const entry of list(f.entries)) {
    const doc = rec(rec(entry.content)?.gedcomx);
    const id = str(entry.id);
    if (!doc || !id) continue;
    const person = toPerson(config, doc, id);
    if (!person) continue;
    const self = list(doc.persons).find((p) => p.id === id)!;
    hits.push(
      compact({
        ...toBrief(config, self),
        score: typeof entry.score === "number" ? entry.score : undefined,
        parents: person.parents,
        spouses: (person.families ?? []).flatMap((fam) => (fam.spouse ? [fam.spouse] : [])),
      }),
    );
  }
  return { ...(typeof f.results === "number" ? { total: f.results } : {}), hits };
};
