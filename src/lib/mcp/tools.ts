import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { todayInVienna } from "@/lib/dates";
import { fromVienna, viennaParts } from "@/lib/meetings";
import { searchAll } from "@/lib/search";
import { ROLE_NAMES, TABS, shiftFollowUp, stageName, type Role, type Stage, type TabId } from "@/lib/pipeline";
import { addStandardTasks, getsStandardTasks, lastRemovedTasks, removeOpenTasks, restoreTasks } from "@/lib/standard-tasks";

// Werkzeuge des MCP-Servers (/api/mcp, docs/MCP.md). Der Agent darf alles, was das Team in der App darf (Maxi, 20.12.):
// alle Stufen (mit denselben Standard-Aufgaben wie in der App), Firmen, Aufgaben, Termine und Meilensteine anlegen,
// ändern und löschen. Daten über den Secret Key (Team-Daten, alle sehen alles wie in der App); private Termine
// anderer bleiben verborgen. Jede Schreibaktion schreibt Verlauf mit actor = Person des Schlüssels und data.via = "mcp".

export class InputError extends Error {}
type Args = Record<string, unknown>;
export type Ctx = { me: { id: string; name: string }; tokenName: string };
export type Tool = {
  name: string;
  description: string;
  inputSchema: object;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
  run: (a: Args, ctx: Ctx) => Promise<unknown>;
};

const APP_URL = "https://hack-vienna-hq.vercel.app";
const VIA = { via: "mcp" } as const;
const db = () => createAdminClient();

// ------------------------------------------------------------------ Helfer

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v: unknown) => (typeof v === "string" ? v.trim() : v == null ? undefined : String(v).trim());
function date(v: unknown, name: string): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const s = String(v);
  if (!DATE.test(s) || new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) !== s) throw new InputError(`${name}: Datum als JJJJ-MM-TT`);
  return s;
}
const P = {
  text: (d: string) => ({ type: "string", description: d }),
  date: (d: string) => ({ type: "string", description: `${d} (JJJJ-MM-TT, leer = entfernen)` }),
  pick: (values: readonly string[], d: string) => ({ type: "string", enum: [...values], description: d }),
};
const FIRMA = { type: "string", description: "Firma: id oder Name (Teil des Namens reicht, wenn eindeutig)" };

type Person = { id: string; name: string; initials: string };
async function loadPeople(): Promise<Person[]> {
  const { data, error } = await db().from("people").select("id, name, initials").order("sort");
  if (error) throw error;
  return data ?? [];
}
const nameOf = (people: Person[], id: string | null) => (id ? (people.find((p) => p.id === id)?.name ?? "?") : null);

/** „ich“, Name („Tim“, „Maxi S“) oder Initialen → people.id; leer → null. */
function personId(people: Person[], v: unknown, ctx: Ctx): string | null {
  const s = str(v)?.toLowerCase();
  if (!s) return null;
  if (["ich", "mir", "mich", "me"].includes(s)) return ctx.me.id;
  const exact = people.filter((p) => p.name.toLowerCase() === s || p.initials.toLowerCase() === s);
  const hits = exact.length ? exact : people.filter((p) => p.name.toLowerCase().startsWith(s));
  if (hits.length === 1) return hits[0].id;
  throw new InputError(`Person „${v}“ ${hits.length ? "nicht eindeutig" : "nicht gefunden"}. Team: ${people.map((p) => p.name).join(", ")}`);
}

const ORG_FIELDS =
  "id, name, roles, category, location, prio, wave, stage, lost_reason, owner_id, existing_contact, warm_via, contact_person, contact_info, url, next_follow_up, notes, capacity, overnight, price, amount, updated_at";
type Org = {
  id: string;
  name: string;
  roles: Role[];
  category: string | null;
  location: string | null;
  prio: string | null;
  wave: number | null;
  stage: Stage;
  lost_reason: string | null;
  owner_id: string | null;
  existing_contact: string | null;
  warm_via: string | null;
  contact_person: string | null;
  contact_info: string | null;
  url: string | null;
  next_follow_up: string | null;
  notes: string | null;
  capacity: string | null;
  overnight: string | null;
  price: string | null;
  amount: number | null;
  updated_at: string;
};

async function allOrgs(): Promise<Org[]> {
  const { data, error } = await db().from("organizations").select(ORG_FIELDS).order("name");
  if (error) throw error;
  return (data ?? []) as Org[];
}

/** Firma über id oder Name finden: exakter Name vor Teil des Namens; mehrdeutig → Liste zur Auswahl. */
async function findOrg(v: unknown): Promise<Org> {
  const ref = str(v);
  if (!ref) throw new InputError("firma fehlt");
  const orgs = await allOrgs();
  const byId = orgs.find((o) => o.id === ref);
  if (byId) return byId;
  const s = ref.toLowerCase();
  const exact = orgs.filter((o) => o.name.toLowerCase() === s);
  const hits = exact.length ? exact : orgs.filter((o) => o.name.toLowerCase().includes(s));
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new InputError(`Firma „${ref}“ nicht gefunden. Mit firmen_suchen nach Teilen des Namens suchen.`);
  throw new InputError(`„${ref}“ ist nicht eindeutig: ${hits.map((o) => `${o.name} (${o.id})`).join("; ")}`);
}

const tabsOf = (o: Pick<Org, "roles">) => TABS.filter((t) => o.roles.some((r) => t.roles.includes(r))).map((t) => t.name);
const orgLink = (o: Pick<Org, "id" | "roles">) => {
  const tab = TABS.find((t) => o.roles.some((r) => t.roles.includes(r)))?.id ?? "partner";
  return `${APP_URL}/pipeline?tab=${tab}&firma=${o.id}`;
};

function orgShort(o: Org, people: Person[]) {
  return {
    id: o.id,
    name: o.name,
    typ: tabsOf(o).join(", "),
    stufe: stageName(o.stage),
    prio: o.prio,
    zustaendig: nameOf(people, o.owner_id),
    ansprechperson: o.contact_person,
    kontakt: o.contact_info,
    nachfassen: o.next_follow_up,
  };
}

async function log(targetType: "organization" | "task" | "meeting" | "milestone", targetId: string, ctx: Ctx, action: string, data: Record<string, unknown> = {}) {
  const { error } = await db().from("activity").insert({ target_type: targetType, target_id: targetId, actor_id: ctx.me.id, action, data: { ...data, ...VIA } });
  if (error) console.error("MCP Verlauf", error);
}

async function notifyAssignment(targetType: "organization" | "task" | "meeting", targetId: string, ctx: Ctx, recipient: string | null) {
  if (!recipient || recipient === ctx.me.id) return;
  await db().from("notifications").insert({ recipient_id: recipient, kind: "assignment", target_type: targetType, target_id: targetId, actor_id: ctx.me.id });
}

const fmtWhen = (iso: string) => {
  const p = viennaParts(new Date(iso));
  return `${p.date} ${p.time}`;
};

/** Termine, die diese Person sehen darf (private nur die eigenen). */
const visibleMeeting = (m: { private_for: string | null }, ctx: Ctx) => !m.private_for || m.private_for === ctx.me.id;

// ------------------------------------------------------------------ Lesen

const STAGE_IDS: Stage[] = ["recherche", "kontaktiert", "im_gespraech", "zugesagt", "fix", "abgesagt"];
const TAB_IDS = TABS.map((t) => t.id);

const read: Tool[] = [
  {
    name: "ueberblick",
    description:
      "Was steht an? Pipeline je Tab und Stufe, Nachfassen bis in 7 Tagen, offene Aufgaben (deine und bald fällige), nächste Meilensteine und Termine. Zuerst aufrufen, wenn jemand fragt, wo das Projekt steht.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: async (_a, ctx) => {
      const today = todayInVienna();
      const in7 = shiftFollowUp(null, today, 7);
      const [people, orgs, tasks, milestones, meetings] = await Promise.all([
        loadPeople(),
        allOrgs(),
        db().from("tasks").select("id, title, status, assignee_id, due_date, organization_id").neq("status", "erledigt"),
        db().from("milestones").select("id, title, due_date, status, area_id").neq("status", "erledigt").order("due_date").limit(6),
        db()
          .from("meetings")
          .select("id, title, starts_at, private_for, organization_id")
          .gte("starts_at", new Date().toISOString())
          .lte("starts_at", new Date(Date.now() + 7 * 864e5).toISOString())
          .order("starts_at"),
      ]);
      const orgName = (id: string | null) => orgs.find((o) => o.id === id)?.name ?? null;
      const pipeline = Object.fromEntries(
        TABS.map((t) => {
          const inTab = orgs.filter((o) => o.roles.some((r) => t.roles.includes(r)));
          const counts = Object.fromEntries(STAGE_IDS.map((s) => [stageName(s), inTab.filter((o) => o.stage === s).length]).filter(([, n]) => n));
          return [t.name, { gesamt: inTab.length, ...counts }];
        })
      );
      const follow = orgs
        .filter((o) => o.next_follow_up && o.next_follow_up <= in7 && o.stage !== "fix" && o.stage !== "abgesagt")
        .sort((a, b) => a.next_follow_up!.localeCompare(b.next_follow_up!))
        .map((o) => ({ ...orgShort(o, people), ueberfaellig: o.next_follow_up! < today }));
      const openTasks = (tasks.data ?? [])
        .filter((t) => t.assignee_id === ctx.me.id || (t.due_date && t.due_date <= in7))
        .sort((a, b) => (a.due_date ?? "9").localeCompare(b.due_date ?? "9"))
        .map((t) => ({ id: t.id, titel: t.title, faellig: t.due_date, zustaendig: nameOf(people, t.assignee_id), firma: orgName(t.organization_id) }));
      return {
        heute: today,
        du_bist: ctx.me.name,
        pipeline,
        deine_firmen: orgs.filter((o) => o.owner_id === ctx.me.id && o.stage !== "abgesagt").length,
        nachfassen_bis_7_tage: follow,
        aufgaben: openTasks,
        naechste_meilensteine: (milestones.data ?? []).map((m) => ({ id: m.id, titel: m.title, faellig: m.due_date, status: m.status })),
        termine_7_tage: (meetings.data ?? []).filter((m) => visibleMeeting(m, ctx)).map((m) => ({ titel: m.title, wann: fmtWhen(m.starts_at), firma: orgName(m.organization_id) })),
      };
    },
  },
  {
    name: "firmen_suchen",
    description:
      "Firmen der Pipeline filtern. tab: partner (Track-Partner), sponsoren, jury, venues. zustaendig: Name oder „ich“. text sucht in Name, Ansprechperson, Kontakt, Ort und Notizen. Ohne Filter alle (Kurzform).",
    inputSchema: {
      type: "object",
      properties: {
        tab: P.pick(TAB_IDS, "Pipeline-Tab"),
        stufe: P.pick(STAGE_IDS, "Stufe"),
        prio: P.pick(["A", "B", "C"], "Prio"),
        zustaendig: P.text("Name aus dem Team oder „ich“; „niemand“ = ohne Zuständige"),
        text: P.text("Suchwort"),
        nachfassen_bis: P.date("nur Firmen mit Nachfassen bis zu diesem Datum"),
      },
    },
    annotations: { readOnlyHint: true },
    run: async (a, ctx) => {
      const people = await loadPeople();
      let orgs = await allOrgs();
      const tab = str(a.tab) as TabId | undefined;
      if (tab) {
        const t = TABS.find((x) => x.id === tab);
        if (!t) throw new InputError(`tab: eines von ${TAB_IDS.join(", ")}`);
        orgs = orgs.filter((o) => o.roles.some((r) => t.roles.includes(r)));
      }
      if (a.stufe) orgs = orgs.filter((o) => o.stage === a.stufe);
      if (a.prio) orgs = orgs.filter((o) => o.prio === a.prio);
      const z = str(a.zustaendig);
      if (z) {
        const id = z.toLowerCase() === "niemand" ? null : personId(people, z, ctx);
        orgs = orgs.filter((o) => o.owner_id === id);
      }
      const bis = date(a.nachfassen_bis, "nachfassen_bis");
      if (bis) orgs = orgs.filter((o) => o.next_follow_up && o.next_follow_up <= bis);
      const words = (str(a.text) ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      if (words.length) {
        orgs = orgs.filter((o) => {
          const hay = [o.name, o.contact_person, o.contact_info, o.location, o.notes, o.category].join(" ").toLowerCase();
          return words.every((w) => hay.includes(w));
        });
      }
      return { anzahl: orgs.length, firmen: orgs.slice(0, 80).map((o) => orgShort(o, people)) };
    },
  },
  {
    name: "firma_lesen",
    description: "Alles zu einer Firma: Felder, Notizen, Kommentare, Verlauf, Aufgaben, Termine und Link ins Tool.",
    inputSchema: { type: "object", properties: { firma: FIRMA }, required: ["firma"] },
    annotations: { readOnlyHint: true },
    run: async (a, ctx) => {
      const [o, people] = await Promise.all([findOrg(a.firma), loadPeople()]);
      const [comments, activity, tasks, meetings] = await Promise.all([
        db().from("comments").select("author_id, body, created_at").eq("target_type", "organization").eq("target_id", o.id).order("created_at"),
        db().from("activity").select("actor_id, action, data, created_at").eq("target_type", "organization").eq("target_id", o.id).order("created_at", { ascending: false }).limit(25),
        db().from("tasks").select("id, title, status, assignee_id, due_date").eq("organization_id", o.id).order("due_date"),
        db().from("meetings").select("title, starts_at, private_for").eq("organization_id", o.id).order("starts_at"),
      ]);
      return {
        id: o.id,
        name: o.name,
        link: orgLink(o),
        typ: o.roles.map((r) => ROLE_NAMES[r]).join(", "),
        kategorie: o.category,
        stufe: stageName(o.stage),
        absagegrund: o.lost_reason,
        prio: o.prio,
        welle: o.wave,
        zustaendig: nameOf(people, o.owner_id),
        bestehender_kontakt: o.existing_contact,
        warm_ueber: o.warm_via,
        ansprechperson: o.contact_person,
        kontakt: o.contact_info,
        website: o.url,
        nachfassen: o.next_follow_up,
        ort: o.location,
        kapazitaet: o.capacity,
        uebernachtung: o.overnight,
        preis: o.price,
        betrag_euro: o.amount,
        notizen: o.notes,
        geaendert: fmtWhen(o.updated_at),
        kommentare: (comments.data ?? []).map((c) => ({ von: nameOf(people, c.author_id), wann: fmtWhen(c.created_at), text: c.body })),
        aufgaben: (tasks.data ?? []).map((t) => ({ id: t.id, titel: t.title, status: t.status, zustaendig: nameOf(people, t.assignee_id), faellig: t.due_date })),
        termine: (meetings.data ?? []).filter((m) => visibleMeeting(m, ctx)).map((m) => ({ titel: m.title, wann: fmtWhen(m.starts_at) })),
        verlauf: (activity.data ?? []).map((v) => ({ wer: nameOf(people, v.actor_id), was: v.action, daten: v.data, wann: fmtWhen(v.created_at) })),
      };
    },
  },
  {
    name: "suchen",
    description: "Suche über alles im Tool: Firmen, Aufgaben, Termine, Dokumente, Entscheidungen, Meilensteine. Mehrere Wörter: jedes muss vorkommen.",
    inputSchema: { type: "object", properties: { q: P.text("Suchwörter") }, required: ["q"] },
    annotations: { readOnlyHint: true },
    run: async (a, ctx) => {
      const q = str(a.q) ?? "";
      const hits = await searchAll(db(), q, 8);
      // Private Termine anderer ausblenden (der Secret Key umgeht die Zugriffsregeln)
      const meetingIds = hits.filter((h) => h.type === "meeting").map((h) => h.id);
      let hidden = new Set<string>();
      if (meetingIds.length) {
        const { data } = await db().from("meetings").select("id, private_for").in("id", meetingIds);
        hidden = new Set((data ?? []).filter((m) => !visibleMeeting(m, ctx)).map((m) => m.id));
      }
      return hits
        .filter((h) => !hidden.has(h.id))
        .map((h) => ({ art: h.type, id: h.id, titel: h.title, info: h.meta, stelle: h.snippet, link: `${APP_URL}${h.href}` }));
    },
  },
];

// ------------------------------------------------------------------ Schreiben

/** Feld im Werkzeug → Spalte. log: Wert im Verlauf mitschreiben (kurze Felder). */
const ORG_EDIT: Record<string, { col: keyof Org; label: string; log?: true }> = {
  prio: { col: "prio", label: "Prio A, B oder C; leer = entfernen", log: true },
  zustaendig: { col: "owner_id", label: "Name aus dem Team oder „ich“; leer = niemand", log: true },
  nachfassen: { col: "next_follow_up", label: "Nachfassen am (JJJJ-MM-TT); leer = entfernen", log: true },
  welle: { col: "wave", label: "Welle 1, 2 oder 3; leer = entfernen", log: true },
  ansprechperson: { col: "contact_person", label: "Name und Funktion der Ansprechperson" },
  kontakt: { col: "contact_info", label: "Mail und/oder Telefon" },
  website: { col: "url", label: "Website" },
  warm_ueber: { col: "warm_via", label: "wer im icons-Netzwerk den Kontakt hat" },
  ort: { col: "location", label: "Standort bzw. Adresse" },
  kapazitaet: { col: "capacity", label: "Venue: Kapazität" },
  uebernachtung: { col: "overnight", label: "Venue: Übernachtung möglich?" },
  preis: { col: "price", label: "Venue: Preis" },
  notizen: { col: "notes", label: "ersetzt die ganzen Notizen; zum Ergänzen lieber notiz_anhaengen" },
  typ: { col: "roles", label: "Typ(en), mehrere mit Komma: track-partner, supporter, tech-partner, jury, venue", log: true },
  kategorie: { col: "category", label: "Kategorie, z. B. Startup, Scale-up, Corporate, VC" },
  bestehender_kontakt: { col: "existing_contact", label: "bestehende Beziehung, z. B. Talent Elevator, Coop" },
  absagegrund: { col: "lost_reason", label: "Grund bei Abgesagt" },
  betrag_euro: { col: "amount", label: "Betrag in Euro (Zahl); leer = entfernen", log: true },
};

function orgValue(key: string, v: unknown, people: Person[], ctx: Ctx): unknown {
  const s = str(v);
  if (key === "prio") {
    if (!s) return null;
    if (!["A", "B", "C"].includes(s.toUpperCase())) throw new InputError("prio: A, B, C oder leer");
    return s.toUpperCase();
  }
  if (key === "zustaendig") return personId(people, s, ctx);
  if (key === "nachfassen") return date(v, "nachfassen");
  if (key === "typ") {
    const roles = (s ?? "").split(",").map((x) => x.trim()).filter(Boolean).map((x) => ROLE_INPUT[x]);
    if (!roles.length || roles.some((r) => !r)) throw new InputError(`typ: eines oder mehrere von ${Object.keys(ROLE_INPUT).join(", ")}`);
    return [...new Set(roles)];
  }
  if (key === "betrag_euro") {
    if (!s) return null;
    const n = Number(s.replace(/[€\s.]/g, "").replace(",", "."));
    if (!Number.isFinite(n) || n < 0) throw new InputError("betrag_euro: Zahl in Euro");
    return n;
  }
  if (key === "welle") {
    if (!s) return null;
    const n = Number(s);
    if (![1, 2, 3].includes(n)) throw new InputError("welle: 1, 2, 3 oder leer");
    return n;
  }
  return s ? s : null;
}

const stamp = (ctx: Ctx) => {
  const [, m, d] = todayInVienna().split("-");
  return `${Number(d)}.${Number(m)}. (${ctx.me.name} über KI)`;
};

const appendNote = (notes: string | null, text: string, ctx: Ctx) => [notes?.trim(), `${stamp(ctx)}: ${text}`].filter(Boolean).join("\n");

async function saveOrg(o: Org, patch: Partial<Org>, ctx: Ctx, people: Person[]) {
  const changed = Object.entries(patch).filter(([k, v]) => JSON.stringify((o as Record<string, unknown>)[k] ?? null) !== JSON.stringify(v ?? null));
  if (!changed.length) return [];
  const { data, error } = await db().from("organizations").update(Object.fromEntries(changed)).eq("id", o.id).select("id");
  if (error) throw error;
  if (!data?.length) throw new Error("nicht gespeichert");
  for (const [col, to] of changed) {
    const short = Object.values(ORG_EDIT).find((f) => f.col === col)?.log;
    await log("organization", o.id, ctx, "updated", short ? { field: col, from: (o as Record<string, unknown>)[col] ?? null, to: to ?? null } : { field: col });
  }
  if (patch.owner_id !== undefined && patch.owner_id !== o.owner_id) await notifyAssignment("organization", o.id, ctx, patch.owner_id);
  return changed.map(([col, to]) => ({ feld: col, vorher: col === "owner_id" ? nameOf(people, o.owner_id) : (o as Record<string, unknown>)[col], nachher: col === "owner_id" ? nameOf(people, to as string | null) : to }));
}

const ROLE_INPUT: Record<string, Role> = { "track-partner": "challenge", supporter: "sponsor", "tech-partner": "tokens", jury: "jury", venue: "venue" };

const write: Tool[] = [
  {
    name: "firma_aendern",
    description:
      "Felder einer Firma ändern. Nur übergebene Felder ändern sich, leerer Text entfernt einen Wert. Für Ergänzungen notiz_anhaengen nutzen (mit Datum und deinem Namen). Kontakte nur aus belegten Quellen.",
    inputSchema: {
      type: "object",
      properties: {
        firma: FIRMA,
        ...Object.fromEntries(Object.entries(ORG_EDIT).map(([k, f]) => [k, P.text(f.label)])),
        notiz_anhaengen: P.text("Zeile, die unten an die Notizen kommt (z. B. Quelle eines Kontakts)"),
      },
      required: ["firma"],
    },
    annotations: { idempotentHint: true },
    run: async (a, ctx) => {
      const [o, people] = await Promise.all([findOrg(a.firma), loadPeople()]);
      const patch: Partial<Org> = {};
      for (const [k, f] of Object.entries(ORG_EDIT)) {
        if (a[k] === undefined) continue;
        (patch as Record<string, unknown>)[f.col] = orgValue(k, a[k], people, ctx);
      }
      const add = str(a.notiz_anhaengen);
      if (add) patch.notes = appendNote(patch.notes !== undefined ? patch.notes : o.notes, add, ctx);
      const changes = await saveOrg(o, patch, ctx, people);
      return { firma: o.name, link: orgLink(o), geaendert: changes.length ? changes : "nichts (Werte waren schon so)" };
    },
  },
  {
    name: "stufe_aendern",
    description:
      "Stufe einer Firma setzen: recherche, kontaktiert, im_gespraech, zugesagt, fix oder abgesagt. Wirkt wie in der App: „kontaktiert“ ohne Nachfass-Datum setzt es auf in 7 Tagen; zugesagt/fix legt die Standard-Aufgaben an; abgesagt entfernt offene Aufgaben der Firma und nimmt das Nachfassen raus (kommen zurück, wenn die Absage zurückgenommen wird).",
    inputSchema: {
      type: "object",
      properties: {
        firma: FIRMA,
        stufe: P.pick(STAGE_IDS, "neue Stufe"),
        absagegrund: P.text("optional bei abgesagt, z. B. „ausgelastet“"),
        notiz_anhaengen: P.text("optional: was passiert ist, z. B. „Anfrage per Mail an events@… raus“"),
      },
      required: ["firma", "stufe"],
    },
    run: async (a, ctx) => {
      const to = str(a.stufe) as Stage;
      if (!STAGE_IDS.includes(to)) throw new InputError(`stufe: eine von ${STAGE_IDS.join(", ")}`);
      const [o, people] = await Promise.all([findOrg(a.firma), loadPeople()]);
      const today = todayInVienna();
      const from = o.stage;
      const add = str(a.notiz_anhaengen);
      const reason = str(a.absagegrund);
      const follow = to === "kontaktiert" && !o.next_follow_up ? shiftFollowUp(null, today, 7) : null;
      const patch: Partial<Org> = {};
      if (from !== to) patch.stage = to;
      if (follow) patch.next_follow_up = follow;
      if (to === "abgesagt" && o.next_follow_up) patch.next_follow_up = null;
      if (to === "abgesagt" && reason) patch.lost_reason = reason;
      if (add) patch.notes = appendNote(o.notes, add, ctx);
      if (!Object.keys(patch).length) return { firma: o.name, stufe: stageName(o.stage), geaendert: "nichts" };
      const { data, error } = await db().from("organizations").update(patch).eq("id", o.id).select("id");
      if (error) throw error;
      if (!data?.length) throw new Error("nicht gespeichert");
      if (patch.stage) await log("organization", o.id, ctx, "stage_changed", { from, to, ...(follow ? { follow } : {}) });
      if (add) await log("organization", o.id, ctx, "updated", { field: "notes" });

      // Aufgaben wie changeStage in pipeline.tsx: zurückholen, Standard-Aufgaben, offene entfernen
      const aufgaben: Record<string, unknown> = {};
      if (patch.stage) {
        if (from === "abgesagt") {
          const rows = await lastRemovedTasks(o.id, db());
          if (rows?.length && (await restoreTasks(rows, db()))) {
            await log("organization", o.id, ctx, "tasks_restored", { count: rows.length });
            aufgaben.zurueckgeholt = rows.length;
          }
        }
        if (getsStandardTasks(from, to)) {
          const added = await addStandardTasks(o, to, today, ctx.me.id, db());
          aufgaben.neu = added === null ? "Fehler beim Anlegen" : added.map((t) => t.title);
        }
        if (to === "abgesagt") {
          const removed = await removeOpenTasks(o.id, db());
          if (removed?.length) {
            await log("organization", o.id, ctx, "tasks_removed", { tasks: removed });
            aufgaben.entfernt = removed.map((t) => t.title);
          }
        }
      }
      return {
        firma: o.name,
        link: orgLink(o),
        stufe: `${stageName(from)} → ${stageName(to)}`,
        nachfassen: patch.next_follow_up !== undefined ? patch.next_follow_up : o.next_follow_up,
        zustaendig: nameOf(people, o.owner_id),
        ...(Object.keys(aufgaben).length ? { aufgaben } : {}),
      };
    },
  },
  {
    name: "firma_loeschen",
    description: "Firma endgültig aus der Pipeline löschen (Aufgaben und Termine bleiben, ohne Firma). Nur für Dubletten oder Fehleinträge; sonst lieber Stufe abgesagt.",
    inputSchema: { type: "object", properties: { firma: FIRMA }, required: ["firma"] },
    annotations: { destructiveHint: true },
    run: async (a, ctx) => {
      const o = await findOrg(a.firma);
      const { error } = await db().from("organizations").delete().eq("id", o.id);
      if (error) throw error;
      await log("organization", o.id, ctx, "deleted", { name: o.name });
      return { geloescht: o.name, id: o.id };
    },
  },
  {
    name: "firma_anlegen",
    description: "Neue Firma in der Pipeline anlegen. Prüft vorher, ob es den Namen schon gibt. typ: track-partner, supporter, tech-partner, jury oder venue.",
    inputSchema: {
      type: "object",
      properties: {
        name: P.text("Name der Firma bzw. Venue"),
        typ: P.pick(Object.keys(ROLE_INPUT), "Typ"),
        prio: P.text("A, B oder C"),
        zustaendig: P.text("Name aus dem Team oder „ich“"),
        ansprechperson: P.text("Name und Funktion"),
        kontakt: P.text("Mail und/oder Telefon"),
        website: P.text("Website"),
        ort: P.text("Standort"),
        notizen: P.text("Notizen, mit Quellen"),
      },
      required: ["name", "typ"],
    },
    run: async (a, ctx) => {
      const name = str(a.name);
      if (!name) throw new InputError("name fehlt");
      const role = ROLE_INPUT[str(a.typ) ?? ""];
      if (!role) throw new InputError(`typ: eines von ${Object.keys(ROLE_INPUT).join(", ")}`);
      const people = await loadPeople();
      const same = (await allOrgs()).filter((o) => o.name.toLowerCase().includes(name.toLowerCase()) || name.toLowerCase().includes(o.name.toLowerCase()));
      if (same.length) throw new InputError(`Gibt es vielleicht schon: ${same.map((o) => `${o.name} (${o.id})`).join("; ")}. Dann firma_aendern nutzen.`);
      const row = {
        name,
        roles: [role],
        prio: orgValue("prio", a.prio, people, ctx),
        owner_id: orgValue("zustaendig", a.zustaendig, people, ctx),
        contact_person: str(a.ansprechperson) || null,
        contact_info: str(a.kontakt) || null,
        url: str(a.website) || null,
        location: str(a.ort) || null,
        notes: str(a.notizen) ? appendNote(null, str(a.notizen)!, ctx) : null,
        source: "über KI",
        created_by: ctx.me.id,
      };
      const { data, error } = await db().from("organizations").insert(row).select("id, roles").single();
      if (error) throw error;
      await log("organization", data.id, ctx, "created");
      if (row.owner_id) await notifyAssignment("organization", data.id, ctx, row.owner_id as string);
      return { angelegt: name, id: data.id, link: orgLink(data as Pick<Org, "id" | "roles">) };
    },
  },
  {
    name: "kommentar_schreiben",
    description: "Kommentar an eine Firma schreiben (sieht das Team im Firmen-Detail). Für kurze Updates, Rückfragen und Ergebnisse von Calls.",
    inputSchema: { type: "object", properties: { firma: FIRMA, text: P.text("Kommentar") }, required: ["firma", "text"] },
    run: async (a, ctx) => {
      const text = str(a.text);
      if (!text) throw new InputError("text fehlt");
      const o = await findOrg(a.firma);
      const { error } = await db().from("comments").insert({ target_type: "organization", target_id: o.id, author_id: ctx.me.id, body: `${text}\n\n(über KI)` });
      if (error) throw error;
      return { firma: o.name, link: orgLink(o), kommentar: "gespeichert" };
    },
  },
  {
    name: "aufgabe_anlegen",
    description: "Aufgabe anlegen, optional an einer Firma. zustaendig: Name oder „ich“ (andere bekommen einen Hinweis in der Inbox).",
    inputSchema: {
      type: "object",
      properties: {
        titel: P.text("kurz, mit Verb"),
        zustaendig: P.text("Name aus dem Team oder „ich“"),
        faellig: P.date("fällig am"),
        firma: { ...FIRMA, description: "optional: Firma, zu der die Aufgabe gehört" },
        beschreibung: P.text("optional"),
      },
      required: ["titel"],
    },
    run: async (a, ctx) => {
      const title = str(a.titel);
      if (!title) throw new InputError("titel fehlt");
      const people = await loadPeople();
      const org = a.firma ? await findOrg(a.firma) : null;
      const row = {
        title,
        description: str(a.beschreibung) || null,
        assignee_id: personId(people, a.zustaendig, ctx),
        due_date: date(a.faellig, "faellig") ?? null,
        organization_id: org?.id ?? null,
        created_by: ctx.me.id,
      };
      const { data, error } = await db().from("tasks").insert(row).select("id").single();
      if (error) throw error;
      await log("task", data.id, ctx, "created");
      await notifyAssignment("task", data.id, ctx, row.assignee_id);
      return { angelegt: title, id: data.id, zustaendig: nameOf(people, row.assignee_id), faellig: row.due_date, firma: org?.name ?? null, link: `${APP_URL}/aufgaben?aufgabe=${data.id}` };
    },
  },
  {
    name: "aufgabe_erledigen",
    description: "Aufgabe als erledigt abhaken (id aus ueberblick, firma_lesen oder suchen).",
    inputSchema: { type: "object", properties: { id: P.text("id der Aufgabe") }, required: ["id"] },
    annotations: { idempotentHint: true },
    run: async (a, ctx) => {
      const id = str(a.id);
      if (!id) throw new InputError("id fehlt");
      const { data: t } = await db().from("tasks").select("id, title, status").eq("id", id).maybeSingle();
      if (!t) throw new InputError(`Aufgabe ${id} nicht gefunden`);
      if (t.status === "erledigt") return { aufgabe: t.title, status: "war schon erledigt" };
      const { error } = await db().from("tasks").update({ status: "erledigt", done_at: new Date().toISOString() }).eq("id", id);
      if (error) throw error;
      await log("task", id, ctx, "status_changed", { from: t.status, to: "erledigt" });
      return { aufgabe: t.title, status: "erledigt" };
    },
  },
  {
    name: "aufgabe_aendern",
    description: "Aufgabe ändern: Titel, Beschreibung, Zuständig, Fällig, Status (offen, laeuft, erledigt), Firma oder Meilenstein. Nur übergebene Felder ändern sich.",
    inputSchema: {
      type: "object",
      properties: {
        id: P.text("id der Aufgabe"),
        titel: P.text("neuer Titel"),
        beschreibung: P.text("neue Beschreibung; leer = entfernen"),
        zustaendig: P.text("Name aus dem Team oder „ich“; leer = niemand"),
        faellig: P.date("fällig am"),
        status: P.pick(["offen", "laeuft", "erledigt"], "Status"),
        firma: { ...FIRMA, description: "Firma, zu der die Aufgabe gehört; leer = keine" },
        meilenstein: P.text("Meilenstein-Nummer, z. B. M4.1; leer = keiner"),
      },
      required: ["id"],
    },
    run: async (a, ctx) => {
      const id = str(a.id);
      const { data: t } = await db().from("tasks").select("*").eq("id", id).maybeSingle();
      if (!t) throw new InputError(`Aufgabe ${id} nicht gefunden`);
      const people = await loadPeople();
      const patch: Record<string, unknown> = {};
      if (a.titel !== undefined) {
        if (!str(a.titel)) throw new InputError("titel darf nicht leer sein");
        patch.title = str(a.titel);
      }
      if (a.beschreibung !== undefined) patch.description = str(a.beschreibung) || null;
      if (a.zustaendig !== undefined) patch.assignee_id = personId(people, a.zustaendig, ctx);
      if (a.faellig !== undefined) patch.due_date = date(a.faellig, "faellig");
      if (a.status !== undefined) {
        const s = str(a.status);
        if (!["offen", "laeuft", "erledigt"].includes(s ?? "")) throw new InputError("status: offen, laeuft oder erledigt");
        patch.status = s;
        patch.done_at = s === "erledigt" ? (t.done_at ?? new Date().toISOString()) : null;
      }
      if (a.firma !== undefined) patch.organization_id = str(a.firma) ? (await findOrg(a.firma)).id : null;
      if (a.meilenstein !== undefined) {
        const m = str(a.meilenstein);
        if (m) {
          const { data: ms } = await db().from("milestones").select("id").eq("id", m).maybeSingle();
          if (!ms) throw new InputError(`Meilenstein ${m} nicht gefunden (meilensteine_lesen)`);
        }
        patch.milestone_id = m || null;
      }
      const changed = Object.entries(patch).filter(([k, v]) => JSON.stringify(t[k] ?? null) !== JSON.stringify(v ?? null));
      if (!changed.length) return { aufgabe: t.title, geaendert: "nichts" };
      const { error } = await db().from("tasks").update(Object.fromEntries(changed)).eq("id", t.id);
      if (error) throw error;
      for (const [k, v] of changed) {
        if (k === "done_at") continue;
        if (k === "status") await log("task", t.id, ctx, "status_changed", { from: t.status, to: v });
        else await log("task", t.id, ctx, "updated", { field: k, from: t[k] ?? null, to: v ?? null });
      }
      if (patch.assignee_id && patch.assignee_id !== t.assignee_id) await notifyAssignment("task", t.id, ctx, patch.assignee_id as string);
      return { aufgabe: (patch.title as string) ?? t.title, geaendert: changed.filter(([k]) => k !== "done_at").map(([k]) => k), link: `${APP_URL}/aufgaben?aufgabe=${t.id}` };
    },
  },
  {
    name: "aufgabe_loeschen",
    description: "Aufgabe endgültig löschen (für Dubletten oder Überholtes; Erledigtes lieber abhaken).",
    inputSchema: { type: "object", properties: { id: P.text("id der Aufgabe") }, required: ["id"] },
    annotations: { destructiveHint: true },
    run: async (a, ctx) => {
      const id = str(a.id);
      const { data, error } = await db().from("tasks").delete().eq("id", id).select("id, title");
      if (error) throw error;
      if (!data?.length) throw new InputError(`Aufgabe ${id} nicht gefunden`);
      await log("task", data[0].id, ctx, "deleted", { title: data[0].title });
      return { geloescht: data[0].title };
    },
  },
];

// ------------------------------------------------------------------ Termine

const MEETING_FIELDS = "id, title, starts_at, duration_min, location, meet_url, area_id, organization_id, attendees, agenda, goals, notes, private_for";
type MeetingRow = { id: string; title: string; starts_at: string; duration_min: number; location: string | null; meet_url: string | null; area_id: string | null; organization_id: string | null; attendees: string[]; agenda: string; goals: string; notes: string; private_for: string | null };

const TIME = /^([01]?\d|2[0-3]):[0-5]\d$/;
function time(v: unknown): string {
  const s = str(v);
  if (!s || !TIME.test(s)) throw new InputError("uhrzeit: HH:MM (Wiener Zeit)");
  return s.padStart(5, "0");
}

async function areaId(v: unknown): Promise<string | null> {
  const s = str(v)?.toLowerCase();
  if (!s) return null;
  const { data } = await db().from("areas").select("id, name");
  const hit = (data ?? []).find((x) => x.id.toLowerCase() === s || String(x.name).toLowerCase() === s);
  if (!hit) throw new InputError(`bereich: einer von ${(data ?? []).map((x) => x.id).join(", ")}`);
  return hit.id;
}

function attendeeIds(people: Person[], v: unknown, ctx: Ctx): string[] {
  const s = str(v);
  if (!s) return [];
  if (s.toLowerCase() === "alle" || s.toLowerCase() === "team") return people.map((p) => p.id);
  return [...new Set(s.split(",").map((x) => personId(people, x, ctx)).filter((x): x is string => !!x))];
}

async function findMeeting(v: unknown, ctx: Ctx): Promise<MeetingRow> {
  const id = str(v);
  if (!id) throw new InputError("id fehlt");
  const { data } = await db().from("meetings").select(MEETING_FIELDS).eq("id", id).maybeSingle();
  if (!data || !visibleMeeting(data, ctx)) throw new InputError(`Termin ${id} nicht gefunden (termine_lesen)`);
  return data as MeetingRow;
}

function meetingOut(m: MeetingRow, people: Person[], orgs: Org[]) {
  const p = viennaParts(m.starts_at);
  return {
    id: m.id,
    titel: m.title,
    datum: p.date,
    uhrzeit: p.time,
    dauer_min: m.duration_min,
    ort: m.location,
    link: m.meet_url,
    bereich: m.area_id,
    firma: orgs.find((o) => o.id === m.organization_id)?.name ?? null,
    teilnehmer: m.attendees.map((id) => nameOf(people, id)),
    ziele: m.goals || null,
    agenda: m.agenda || null,
    notizen: m.notes || null,
    nur_fuer_mich: !!m.private_for,
    im_tool: `${APP_URL}/termine?termin=${m.id}`,
  };
}

const MEETING_INPUT = {
  titel: P.text("Titel"),
  datum: P.date("Datum"),
  uhrzeit: P.text("Beginn HH:MM, Wiener Zeit"),
  dauer_min: P.text("Dauer in Minuten (Standard 60)"),
  ort: P.text("Ort"),
  link: P.text("Video-Link (Meet, Teams, Zoom)"),
  bereich: P.text("Bereich: partner, sponsoren, venue, marketing, jury, teilnehmer, event"),
  firma: { ...FIRMA, description: "Firma aus der Pipeline (Partner-Call)" },
  teilnehmer: P.text("Team-Mitglieder mit Komma, z. B. „Maxi S, Maxi D“, oder „alle“"),
  ziele: P.text("Ziele (Markdown)"),
  agenda: P.text("Agenda (Markdown)"),
  notizen: P.text("Notizen (Markdown)"),
};

const meetingTools: Tool[] = [
  {
    name: "termine_lesen",
    description: "Termine in einem Zeitraum (Standard: heute bis in 30 Tagen), mit Teilnehmern, Firma, Zielen und Agenda.",
    inputSchema: { type: "object", properties: { von: P.date("ab"), bis: P.date("bis") } },
    annotations: { readOnlyHint: true },
    run: async (a, ctx) => {
      const today = todayInVienna();
      const von = date(a.von, "von") ?? today;
      const bis = date(a.bis, "bis") ?? shiftFollowUp(null, today, 30);
      const [people, orgs, res] = await Promise.all([
        loadPeople(),
        allOrgs(),
        db().from("meetings").select(MEETING_FIELDS).gte("starts_at", fromVienna(von, "00:00")).lte("starts_at", fromVienna(bis, "23:59")).order("starts_at"),
      ]);
      if (res.error) throw res.error;
      return ((res.data ?? []) as MeetingRow[]).filter((m) => visibleMeeting(m, ctx)).map((m) => meetingOut(m, people, orgs));
    },
  },
  {
    name: "termin_anlegen",
    description: "Termin anlegen (Call, Meeting, Deadline-Termin). Datum + Uhrzeit in Wiener Zeit. Teilnehmer bekommen einen Hinweis in der Inbox; der Termin landet auch in ihrem Google-Kalender „hack-vienna HQ“.",
    inputSchema: { type: "object", properties: { ...MEETING_INPUT, nur_fuer_mich: P.pick(["ja", "nein"], "privat, nur ich sehe ihn") }, required: ["titel", "datum", "uhrzeit"] },
    run: async (a, ctx) => {
      const title = str(a.titel);
      if (!title) throw new InputError("titel fehlt");
      const d = date(a.datum, "datum");
      if (!d) throw new InputError("datum fehlt");
      const people = await loadPeople();
      const dur = a.dauer_min !== undefined ? Number(a.dauer_min) : 60;
      if (!Number.isInteger(dur) || dur < 5 || dur > 1440) throw new InputError("dauer_min: 5 bis 1440");
      const priv = str(a.nur_fuer_mich) === "ja";
      const org = a.firma && !priv ? await findOrg(a.firma) : null;
      const row = {
        title,
        starts_at: fromVienna(d, time(a.uhrzeit)),
        duration_min: dur,
        location: str(a.ort) || null,
        meet_url: str(a.link) || null,
        area_id: await areaId(a.bereich),
        organization_id: org?.id ?? null,
        attendees: priv ? [] : attendeeIds(people, a.teilnehmer, ctx),
        goals: str(a.ziele) ?? "",
        agenda: str(a.agenda) ?? "",
        notes: str(a.notizen) ?? "",
        private_for: priv ? ctx.me.id : null,
        created_by: ctx.me.id,
      };
      const { data, error } = await db().from("meetings").insert(row).select(MEETING_FIELDS).single();
      if (error) throw error;
      if (!priv) {
        await log("meeting", data.id, ctx, "created");
        for (const p of row.attendees) await notifyAssignment("meeting", data.id, ctx, p);
        if (org) await log("organization", org.id, ctx, "meeting_linked", { meeting_id: data.id, title, starts_at: row.starts_at });
      }
      return { angelegt: meetingOut(data as MeetingRow, people, org ? [org] : []) };
    },
  },
  {
    name: "termin_aendern",
    description: "Termin ändern (verschieben, Teilnehmer, Ort, Ziele, Agenda, Notizen, Firma). Nur übergebene Felder ändern sich; Datum oder Uhrzeit allein verschiebt den Termin.",
    inputSchema: { type: "object", properties: { id: P.text("id des Termins (termine_lesen)"), ...MEETING_INPUT }, required: ["id"] },
    run: async (a, ctx) => {
      const m = await findMeeting(a.id, ctx);
      const people = await loadPeople();
      const patch: Record<string, unknown> = {};
      if (a.titel !== undefined) patch.title = str(a.titel) || m.title;
      if (a.datum !== undefined || a.uhrzeit !== undefined) {
        const now = viennaParts(m.starts_at);
        const d = a.datum !== undefined ? date(a.datum, "datum") : now.date;
        if (!d) throw new InputError("datum darf nicht leer sein");
        patch.starts_at = fromVienna(d, a.uhrzeit !== undefined ? time(a.uhrzeit) : now.time);
      }
      if (a.dauer_min !== undefined) {
        const dur = Number(a.dauer_min);
        if (!Number.isInteger(dur) || dur < 5 || dur > 1440) throw new InputError("dauer_min: 5 bis 1440");
        patch.duration_min = dur;
      }
      if (a.ort !== undefined) patch.location = str(a.ort) || null;
      if (a.link !== undefined) patch.meet_url = str(a.link) || null;
      if (a.bereich !== undefined) patch.area_id = await areaId(a.bereich);
      if (a.firma !== undefined) patch.organization_id = str(a.firma) ? (await findOrg(a.firma)).id : null;
      if (a.teilnehmer !== undefined && !m.private_for) patch.attendees = attendeeIds(people, a.teilnehmer, ctx);
      if (a.ziele !== undefined) patch.goals = str(a.ziele) ?? "";
      if (a.agenda !== undefined) patch.agenda = str(a.agenda) ?? "";
      if (a.notizen !== undefined) patch.notes = str(a.notizen) ?? "";
      const changed = Object.entries(patch).filter(([k, v]) => JSON.stringify((m as Record<string, unknown>)[k] ?? null) !== JSON.stringify(v ?? null));
      if (!changed.length) return { termin: m.title, geaendert: "nichts" };
      const { data, error } = await db().from("meetings").update(Object.fromEntries(changed)).eq("id", m.id).select(MEETING_FIELDS).single();
      if (error) throw error;
      if (!m.private_for) {
        for (const [k] of changed) await log("meeting", m.id, ctx, "updated", { field: k });
        const added = ((patch.attendees as string[] | undefined) ?? []).filter((p) => !m.attendees.includes(p));
        for (const p of added) await notifyAssignment("meeting", m.id, ctx, p);
      }
      return { geaendert: changed.map(([k]) => k), termin: meetingOut(data as MeetingRow, people, await allOrgs()) };
    },
  },
  {
    name: "termin_loeschen",
    description: "Termin endgültig löschen (verschwindet auch aus den Google-Kalendern).",
    inputSchema: { type: "object", properties: { id: P.text("id des Termins") }, required: ["id"] },
    annotations: { destructiveHint: true },
    run: async (a, ctx) => {
      const m = await findMeeting(a.id, ctx);
      const { error } = await db().from("meetings").delete().eq("id", m.id);
      if (error) throw error;
      if (!m.private_for) await log("meeting", m.id, ctx, "deleted", { title: m.title, starts_at: m.starts_at });
      return { geloescht: m.title, wann: fmtWhen(m.starts_at) };
    },
  },
];

// ------------------------------------------------------------------ Meilensteine (Roadmap)

type MilestoneRow = { id: string; parent_id: string | null; title: string; description: string | null; start_date: string | null; due_date: string; baseline_due: string | null; area_id: string; status: string; sort: number };
const MS_FIELDS = "id, parent_id, title, description, start_date, due_date, baseline_due, area_id, status, sort";
const MS_STATUS = ["offen", "laeuft", "erledigt", "verzoegert"];

async function allMilestones(): Promise<MilestoneRow[]> {
  const { data, error } = await db().from("milestones").select(MS_FIELDS).order("due_date").order("sort");
  if (error) throw error;
  return (data ?? []) as MilestoneRow[];
}

/** Wie nextMilestoneId in use-milestones.ts: M<n> bzw. M<n>.<k>; Nummern gelöschter Meilensteine (Verlauf) bleiben vergeben. */
async function nextMsId(list: MilestoneRow[], parentId: string | null) {
  const { data } = await db().from("activity").select("target_id").eq("target_type", "milestone");
  const ids = [...list.map((m) => m.id), ...(data ?? []).map((x) => String(x.target_id))];
  const nums = (re: RegExp) => ids.map((id) => id.match(re)?.[1]).filter((x): x is string => !!x).map(Number);
  if (!parentId) return `M${Math.max(0, ...nums(/^M(\d+)$/)) + 1}`;
  const esc = parentId.replace(".", "\\.");
  return `${parentId}.${Math.max(0, ...nums(new RegExp(`^${esc}\\.(\\d+)$`))) + 1}`;
}

const msOut = (m: MilestoneRow) => ({ id: m.id, unter: m.parent_id, titel: m.title, beschreibung: m.description, beginn: m.start_date, faellig: m.due_date, urspruenglich: m.baseline_due, bereich: m.area_id, status: m.status });

const milestoneTools: Tool[] = [
  {
    name: "meilensteine_lesen",
    description: "Alle Meilensteine der Roadmap mit Unterpunkten, Status (offen, laeuft, erledigt, verzoegert), Fälligkeit und Bereich. Mit offen_nur = ja nur nicht erledigte.",
    inputSchema: { type: "object", properties: { offen_nur: P.pick(["ja", "nein"], "nur nicht erledigte") } },
    annotations: { readOnlyHint: true },
    run: async (a) => {
      let list = await allMilestones();
      if (str(a.offen_nur) === "ja") list = list.filter((m) => m.status !== "erledigt");
      return list.map(msOut);
    },
  },
  {
    name: "meilenstein_anlegen",
    description: "Neuen Meilenstein oder Unterpunkt (unter = z. B. M4) anlegen. Die Nummer vergibt das Tool.",
    inputSchema: {
      type: "object",
      properties: {
        titel: P.text("Titel"),
        faellig: P.date("fällig am"),
        bereich: P.text("Bereich: partner, sponsoren, venue, marketing, jury, teilnehmer, event"),
        unter: P.text("optional: Nummer des Hauptmeilensteins für einen Unterpunkt"),
        beschreibung: P.text("optional"),
        beginn: P.date("optional: Beginn bei Zeiträumen"),
      },
      required: ["titel", "faellig", "bereich"],
    },
    run: async (a, ctx) => {
      const title = str(a.titel);
      if (!title) throw new InputError("titel fehlt");
      const due = date(a.faellig, "faellig");
      if (!due) throw new InputError("faellig fehlt");
      const area = await areaId(a.bereich);
      if (!area) throw new InputError("bereich fehlt");
      const list = await allMilestones();
      const parent = str(a.unter) || null;
      if (parent && !list.some((m) => m.id === parent && !m.parent_id)) throw new InputError(`unter: Hauptmeilenstein ${parent} nicht gefunden`);
      for (let i = 0; i < 3; i++) {
        const id = await nextMsId(list, parent);
        const row = { id, parent_id: parent, title, description: str(a.beschreibung) || null, start_date: date(a.beginn, "beginn") ?? null, due_date: due, baseline_due: due, area_id: area, status: "offen", sort: list.filter((m) => m.parent_id === parent).length };
        const { error } = await db().from("milestones").insert(row);
        if (!error) {
          await log("milestone", id, ctx, "created");
          if (parent) await log("milestone", parent, ctx, "sub_created", { id, title });
          return { angelegt: msOut(row as MilestoneRow), link: `${APP_URL}/roadmap` };
        }
        if (error.code !== "23505") throw error;
        list.push({ id } as MilestoneRow);
      }
      throw new Error("Nummer belegt");
    },
  },
  {
    name: "meilenstein_aendern",
    description: "Meilenstein ändern: Titel, Beschreibung, Fällig, Beginn, Bereich oder Status (offen, laeuft, erledigt, verzoegert).",
    inputSchema: {
      type: "object",
      properties: {
        id: P.text("Nummer, z. B. M4.1"),
        titel: P.text("neuer Titel"),
        beschreibung: P.text("neue Beschreibung; leer = entfernen"),
        faellig: P.date("fällig am"),
        beginn: P.date("Beginn"),
        bereich: P.text("Bereich"),
        status: P.pick(MS_STATUS, "Status"),
      },
      required: ["id"],
    },
    run: async (a, ctx) => {
      const id = str(a.id);
      const m = (await allMilestones()).find((x) => x.id === id);
      if (!m) throw new InputError(`Meilenstein ${id} nicht gefunden (meilensteine_lesen)`);
      const patch: Record<string, unknown> = {};
      if (a.titel !== undefined) {
        if (!str(a.titel)) throw new InputError("titel darf nicht leer sein");
        patch.title = str(a.titel);
      }
      if (a.beschreibung !== undefined) patch.description = str(a.beschreibung) || null;
      if (a.faellig !== undefined) {
        const d = date(a.faellig, "faellig");
        if (!d) throw new InputError("faellig darf nicht leer sein");
        patch.due_date = d;
      }
      if (a.beginn !== undefined) patch.start_date = date(a.beginn, "beginn");
      if (a.bereich !== undefined) patch.area_id = (await areaId(a.bereich)) ?? m.area_id;
      const extra: Record<string, unknown> = {};
      if (a.status !== undefined) {
        const s = str(a.status) ?? "";
        if (!MS_STATUS.includes(s)) throw new InputError(`status: ${MS_STATUS.join(", ")}`);
        patch.status = s;
        if (s !== m.status) extra.done_at = s === "erledigt" ? new Date().toISOString() : null;
      }
      const changed = Object.entries(patch).filter(([k, v]) => JSON.stringify((m as Record<string, unknown>)[k] ?? null) !== JSON.stringify(v ?? null));
      if (!changed.length) return { meilenstein: m.id, geaendert: "nichts" };
      const { error } = await db().from("milestones").update({ ...Object.fromEntries(changed), ...extra }).eq("id", m.id);
      if (error) throw error;
      for (const [k, v] of changed) {
        if (k === "status") await log("milestone", m.id, ctx, "status_changed", { from: m.status, to: v });
        else await log("milestone", m.id, ctx, "updated", { field: k, from: (m as Record<string, unknown>)[k] ?? null, to: v ?? null });
      }
      return { meilenstein: m.id, titel: (patch.title as string) ?? m.title, geaendert: changed.map(([k]) => k) };
    },
  },
  {
    name: "meilenstein_loeschen",
    description: "Meilenstein löschen. Ein Hauptmeilenstein mit Unterpunkten nur mit mit_unterpunkten = ja. Aufgaben daran verlieren nur die Verknüpfung.",
    inputSchema: { type: "object", properties: { id: P.text("Nummer, z. B. M3.2"), mit_unterpunkten: P.pick(["ja", "nein"], "Unterpunkte mitlöschen") }, required: ["id"] },
    annotations: { destructiveHint: true },
    run: async (a, ctx) => {
      const id = str(a.id);
      const list = await allMilestones();
      const m = list.find((x) => x.id === id);
      if (!m) throw new InputError(`Meilenstein ${id} nicht gefunden`);
      const subs = list.filter((x) => x.parent_id === m.id);
      if (subs.length && str(a.mit_unterpunkten) !== "ja") throw new InputError(`${m.id} hat Unterpunkte (${subs.map((s) => s.id).join(", ")}). Mit mit_unterpunkten = ja alle löschen.`);
      const { error } = await db().from("milestones").delete().eq("id", m.id);
      if (error) throw error;
      await log("milestone", m.id, ctx, "deleted", { title: m.title, subs: subs.map((s) => s.id) });
      if (m.parent_id) await log("milestone", m.parent_id, ctx, "sub_deleted", { id: m.id, title: m.title });
      return { geloescht: [m.id, ...subs.map((s) => s.id)] };
    },
  },
];

export const TOOLS: Tool[] = [...read, ...write, ...meetingTools, ...milestoneTools];
