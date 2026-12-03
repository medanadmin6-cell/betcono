import { deriveMarkets } from "./odds";
import type { FeedMatch } from "./fixtures";
import type { MatchResult } from "./results";

/**
 * Fallback football feed: ESPN's public scoreboard. No key, no quota.
 *
 * Used only when API-Football gives us nothing, most often because the daily
 * request limit has run out, so the board shows real matches instead of going
 * blank until the quota resets. These are real fixtures carrying real
 * bookmaker prices: a match without a full 1X2 book is dropped rather than
 * priced by us.
 *
 * Ids are prefixed so they can never be mistaken for an API-Football fixture
 * id. A bare numeric ESPN id would collide with a different real fixture, and
 * settlement reads scores by id, so a collision would settle a ticket against
 * the wrong match. Tickets struck on these fixtures are settled from ESPN too
 * (fetchEspnResults), because API-Football does not know these ids.
 */

const BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer/all";

export const ESPN_ID_PREFIX = "espn-";

/** Whether an id came from this feed rather than API-Football. */
export function isEspnId(id: string): boolean {
  return id.startsWith(ESPN_ID_PREFIX);
}

const TTL_MS = 60_000;
const TIMEOUT_MS = 8_000;
let cache: { at: number; value: FeedMatch[] } | null = null;

interface Side {
  open?: { odds?: string };
  close?: { odds?: string };
}

interface Competitor {
  homeAway?: "home" | "away";
  score?: string;
  linescores?: { displayValue?: string }[];
  team?: { displayName?: string; logo?: string };
}

interface Competition {
  status?: { displayClock?: string; type?: { name?: string; state?: string } };
  venue?: { address?: { country?: string } };
  altGameNote?: string;
  competitors?: Competitor[];
  odds?: {
    moneyline?: { home?: Side; away?: Side; draw?: Side };
    drawOdds?: { moneyLine?: number };
  }[];
}

interface Event {
  id: string;
  date: string;
  season?: { slug?: string };
  competitions?: Competition[];
}

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error("[espn]", res.status, url);
      return null;
    }
    return (await res.json()) as T;
  } catch (err) {
    console.error("[espn] threw", url, err);
    return null;
  }
}

/** American odds ("-245", "+650", "EVEN") to decimal. 0 when unusable. */
export function americanToDecimal(value: string | number | undefined | null): number {
  if (value == null) return 0;
  if (typeof value === "string" && value.trim().toUpperCase() === "EVEN") return 2;
  const n = typeof value === "number" ? value : parseFloat(value);
  if (!Number.isFinite(n) || n === 0) return 0;
  return Number((n > 0 ? 1 + n / 100 : 1 + 100 / Math.abs(n)).toFixed(2));
}

/** The closing price where the book has one, the opening price otherwise. */
function sidePrice(side: Side | undefined): number {
  return americanToDecimal(side?.close?.odds ?? side?.open?.odds);
}

/** "2026-27-english-premier-league" to "English Premier League". */
export function leagueFromSlug(slug: string | undefined): string {
  const words = (slug ?? "")
    .replace(/^\d{4}(-\d{2,4})?-/, "")
    .split("-")
    .filter(Boolean);
  if (!words.length) return "";
  return words
    .map((w) => (/^(uefa|fifa|caf|afc|mls|fa|efl|usl|dfb|u\d{2})$/.test(w) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
    .join(" ");
}

function toFeedMatch(ev: Event): FeedMatch | null {
  const comp = ev.competitions?.[0];
  if (!comp || !/^\d{1,12}$/.test(String(ev.id))) return null;

  const home = comp.competitors?.find((c) => c.homeAway === "home");
  const away = comp.competitors?.find((c) => c.homeAway === "away");
  if (!home?.team?.displayName || !away?.team?.displayName) return null;

  const book = comp.odds?.[0];
  const oddsHome = sidePrice(book?.moneyline?.home);
  const oddsAway = sidePrice(book?.moneyline?.away);
  const oddsDraw = sidePrice(book?.moneyline?.draw) || americanToDecimal(book?.drawOdds?.moneyLine);
  // No book, no match. A price we made up is worse than one fewer fixture.
  if (oddsHome <= 1 || oddsDraw <= 1 || oddsAway <= 1) return null;

  const type = comp.status?.type?.name ?? "";
  if (type === "STATUS_POSTPONED" || type === "STATUS_CANCELED") return null;

  const state = comp.status?.type?.state;
  // A finished match is not bettable and does not belong on the board.
  if (state === "post") return null;
  const isLive = state === "in";

  const kickoff = new Date(ev.date);
  if (Number.isNaN(kickoff.getTime())) return null;

  const scoreHome = Number(home.score);
  const scoreAway = Number(away.score);

  return {
    id: `${ESPN_ID_PREFIX}${ev.id}`,
    source: "api",
    league: comp.altGameNote || leagueFromSlug(ev.season?.slug) || "Football",
    country: comp.venue?.address?.country ?? "World",
    sport: "football",
    homeTeam: home.team.displayName,
    awayTeam: away.team.displayName,
    homeCrest: home.team.logo ?? null,
    awayCrest: away.team.logo ?? null,
    kickoff: kickoff.toISOString(),
    isLive,
    isLocked: isLive, // Live betting is locked platform-wide.
    postponed: false,
    minuteLabel: isLive
      ? type === "STATUS_HALFTIME"
        ? "HT"
        : (comp.status?.displayClock ?? "").trim() || "LIVE"
      : "",
    scoreHome: isLive && Number.isFinite(scoreHome) ? scoreHome : null,
    scoreAway: isLive && Number.isFinite(scoreAway) ? scoreAway : null,
    bestOdds: false,
    markets: deriveMarkets(oddsHome, oddsDraw, oddsAway),
  };
}

/**
 * Today's and tomorrow's football from ESPN, priced and ready for the board.
 *
 * Degrades to an empty list rather than throwing: this is already the path
 * taken when the primary feed has failed, and a fallback that throws would
 * take the whole board down with it.
 */
export async function fetchEspnFixtures(): Promise<FeedMatch[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.value;

  const days = [0, 1].map((offset) =>
    new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10).replace(/-/g, ""),
  );

  const pages = await Promise.all(
    days.map((ymd) => getJson<{ events?: Event[] }>(`${BASE}/scoreboard?dates=${ymd}&limit=300`)),
  );

  const out: FeedMatch[] = [];
  const seen = new Set<string>();
  for (const page of pages) {
    for (const ev of page?.events ?? []) {
      if (seen.has(ev.id)) continue;
      const match = toFeedMatch(ev);
      if (!match) continue;
      seen.add(ev.id);
      out.push(match);
    }
  }

  // Both days failing keeps the last good list rather than emptying the board.
  if (pages.every((p) => p === null)) return cache?.value ?? [];

  cache = { at: Date.now(), value: out };
  return out;
}

// ---------------------------------------------------------------- results

const RESULT_TTL_MS = 5 * 60_000;
/** A match that is not over yet is not asked about again for this long. */
const RECHECK_MS = 60_000;

const resultCache = new Map<string, { at: number; value: MatchResult | null }>();

interface Summary {
  header?: {
    id?: string;
    competitions?: { status?: { type?: { name?: string } }; competitors?: Competitor[] }[];
  };
}

function wholeNumber(value: string | undefined): number | null {
  if (value === undefined || !/^\d{1,2}$/.test(value.trim())) return null;
  return Number(value);
}

/**
 * The finished result of one summary, or null when it cannot be settled.
 *
 * Only a normal ninety-minute finish settles. Extra time and penalties carry a
 * score that includes goals after ninety minutes, which 1X2 is not judged on,
 * so those stay pending for the operator, as do abandoned and postponed games.
 */
export function espnResult(summary: Summary, eventId: string): MatchResult | null {
  if (String(summary.header?.id ?? "") !== eventId) return null;
  const comp = summary.header?.competitions?.[0];
  if (comp?.status?.type?.name !== "STATUS_FULL_TIME") return null;

  const home = comp.competitors?.find((c) => c.homeAway === "home");
  const away = comp.competitors?.find((c) => c.homeAway === "away");
  const fullHome = wholeNumber(home?.score);
  const fullAway = wholeNumber(away?.score);
  if (fullHome === null || fullAway === null) return null;

  // Two periods, first then second half. The half-time score is only trusted
  // when both halves are there and add up to the final score.
  const halves = (c: Competitor | undefined) =>
    c?.linescores?.length === 2 ? c.linescores.map((l) => wholeNumber(l.displayValue)) : null;
  const h = halves(home);
  const a = halves(away);
  const consistent =
    h !== null && a !== null &&
    h[0] !== null && h[1] !== null && a[0] !== null && a[1] !== null &&
    h[0] + h[1] === fullHome && a[0] + a[1] === fullAway;

  return {
    home: fullHome,
    away: fullAway,
    htHome: consistent ? h![0] : null,
    htAway: consistent ? a![0] : null,
    cornersHome: null,
    cornersAway: null,
    finished: true,
  };
}

/** Finished results for ESPN fixture ids (with the prefix), for settlement. */
export async function fetchEspnResults(ids: string[]): Promise<Map<string, MatchResult>> {
  const out = new Map<string, MatchResult>();

  // A few at a time: a summary is a large document.
  const wanted: string[] = [];
  for (const id of ids) {
    const hit = resultCache.get(id);
    if (hit && Date.now() - hit.at < (hit.value ? RESULT_TTL_MS : RECHECK_MS)) {
      if (hit.value) out.set(id, hit.value);
    } else {
      wanted.push(id);
    }
  }

  for (let i = 0; i < wanted.length; i += 5) {
    await Promise.all(
      wanted.slice(i, i + 5).map(async (id) => {
        const eventId = id.slice(ESPN_ID_PREFIX.length);
        if (!/^\d{1,12}$/.test(eventId)) return;
        const summary = await getJson<Summary>(`${BASE}/summary?event=${eventId}`);
        const value = summary ? espnResult(summary, eventId) : null;
        if (resultCache.size > 500) resultCache.clear();
        resultCache.set(id, { at: Date.now(), value });
        if (value) out.set(id, value);
      }),
    );
  }

  return out;
}
