import { db } from "./supabase";
import {
  fetchFixtures,
  fetchLiveFixtures,
  fetchOdds,
  fetchFixtureOdds,
  syntheticOdds,
  isFinished,
  isLiveStatus,
} from "./api-football";
import { buildMarkets } from "./markets";
import { matchClock, scoreFromTimeline } from "./clock";
import { deriveMarkets, driftOdds, applyBoost, type Market } from "./odds";
import { correctScoreMarket, goalCountMarkets, teamMarkets } from "./scoreline";
import { fetchEspnFixtures, isEspnId } from "./espn";

/**
 * The public fixture feed.
 *
 * Merges two sources — upstream API-Football fixtures and operator-created
 * custom matches — applies operator overrides on top of whichever source a
 * fixture came from, and filters finished matches out of both.
 *
 * If Supabase is unavailable the custom matches are dropped and the upstream
 * fixtures still render: the feed degrades to fewer matches, never to none.
 *
 * Fallback: lib/espn.ts is an ESPN feed used only when API-Football returns
 * nothing.
 */

export interface FeedMatch {
  id: string;
  source: "api" | "custom";
  league: string;
  country: string;
  sport: string;
  homeTeam: string;
  awayTeam: string;
  homeCrest: string | null;
  awayCrest: string | null;
  kickoff: string;
  isLive: boolean;
  isLocked: boolean;
  postponed: boolean;
  minuteLabel: string;
  scoreHome: number | null;
  scoreAway: number | null;
  bestOdds: boolean;
  markets: Market[];
}

interface CustomRow {
  id: string;
  home_team: string;
  away_team: string;
  home_crest: string | null;
  away_crest: string | null;
  league: string;
  sport: string;
  kickoff: string;
  odds_home: number;
  odds_draw: number;
  odds_away: number;
  goal_timeline: { minute: number; team: "home" | "away" }[];
  is_live: boolean;
  is_locked: boolean;
  best_odds: boolean;
  final_home: number | null;
  final_away: number | null;
  finished: boolean;
}

interface OverrideRow {
  match_id: string;
  score_home: number | null;
  score_away: number | null;
  minute: number | null;
  is_live: boolean | null;
  is_locked: boolean | null;
  postponed: boolean | null;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function tomorrow(): string {
  return new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
}

export async function getFeed(opts: { fresh?: boolean } = {}): Promise<FeedMatch[]> {
  const [upstream, custom, overrides] = await Promise.all([
    loadUpstream(),
    loadCustom(opts.fresh),
    loadOverrides(opts.fresh),
  ]);

  // ESPN only when API-Football gave us nothing, which is what an exhausted
  // daily quota looks like. It is a fallback rather than a supplement: showing
  // both would put the same match on the board twice under two different ids.
  const fallback = upstream.length === 0 ? await fetchEspnFixtures() : [];

  const merged = [...custom, ...upstream, ...fallback];

  const withOverrides = merged.map((m) => {
    const o = overrides.get(m.id);
    if (!o) return m;
    return {
      ...m,
      scoreHome: o.score_home ?? m.scoreHome,
      scoreAway: o.score_away ?? m.scoreAway,
      minuteLabel: o.minute != null ? `${o.minute}'` : m.minuteLabel,
      isLive: o.is_live ?? m.isLive,
      // Live betting is locked, and a postponed fixture is never bettable.
      isLocked: (o.is_locked ?? m.isLocked) || Boolean(o.postponed),
      postponed: o.postponed ?? m.postponed,
    };
  });

  // A postponed fixture still shows, so a player who bet on it can see why.
  return withOverrides.sort((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    return new Date(a.kickoff).getTime() - new Date(b.kickoff).getTime();
  });
}

async function loadUpstream(): Promise<FeedMatch[]> {
  const dates = [today(), tomorrow()];
  const [fixturesByDate, oddsByDate, liveFixtures] = await Promise.all([
    Promise.all(dates.map((d) => fetchFixtures(d))),
    Promise.all(dates.map((d) => fetchOdds(d))),
    // Fetched separately: the dated card is whitelisted, and at most hours the
    // football actually being played sits outside that list.
    fetchLiveFixtures(),
  ]);

  const out: FeedMatch[] = [];
  const seen = new Set<string>();

  // Live first, so a match appearing in both keeps its in-play state.
  const sources = [liveFixtures, ...fixturesByDate];
  const oddsFor = [new Map<string, { home: number; draw: number; away: number }>(), ...oddsByDate];

  for (let i = 0; i < sources.length; i++) {
    const odds = oddsFor[i];
    for (const f of sources[i]) {
      if (isFinished(f.statusShort)) continue;
      if (seen.has(f.id)) continue;
      seen.add(f.id);

      // Any market upstream did not price is derived locally from 1X2, so the
      // market selector always has something to show.
      const priced = odds.get(f.id) ?? oddsByDate[0].get(f.id) ?? syntheticOdds(f.id);
      const live = isLiveStatus(f.statusShort);

      out.push({
        id: f.id,
        source: "api",
        league: f.league,
        country: f.country,
        sport: "football",
        homeTeam: f.homeTeam,
        awayTeam: f.awayTeam,
        homeCrest: f.homeCrest,
        awayCrest: f.awayCrest,
        kickoff: f.kickoff,
        isLive: live,
        isLocked: live, // Live betting is locked platform-wide.
        postponed: f.statusShort === "PST",
        // Only live state is labelled server-side. A kickoff time is left for
        // the browser to format, so it shows in the player's own timezone
        // rather than the host's.
        minuteLabel: live ? (f.minute != null ? `${f.minute}'` : "LIVE") : "",
        scoreHome: f.scoreHome,
        scoreAway: f.scoreAway,
        bestOdds: false,
        markets: deriveMarkets(priced.home, priced.draw, priced.away),
      });
    }
  }

  return out;
}

/**
 * Everything derivable from a 1X2 price.
 *
 * The board only needs the headline markets, so the feed carries the short set
 * and this is built on the details page, where a player has actually asked to
 * see a match. Every price in it is fitted to the same 1X2, so the markets
 * agree with one another.
 */
export function fullDerivedMarkets(home: number, draw: number, away: number): Market[] {
  return [
    ...deriveMarkets(home, draw, away),
    ...teamMarkets(home, draw, away),
    ...goalCountMarkets(home, draw, away),
    correctScoreMarket(home, draw, away),
  ];
}

/**
 * The feed is polled every 30 seconds by every open page, and each poll used
 * to read both operator tables again. The rows barely change, so they are
 * kept for a few seconds and shared by everyone this instance serves. Only
 * the rows are kept: clocks, scores and drifted odds are still worked out on
 * every request. Anything that moves money asks for `fresh` and skips this.
 */
const ROWS_TTL_MS = 15_000;
let customRowsCache: { at: number; rows: CustomRow[] } | null = null;
let overrideRowsCache: { at: number; rows: OverrideRow[] } | null = null;

async function customRows(fresh?: boolean): Promise<CustomRow[]> {
  if (!fresh && customRowsCache && Date.now() - customRowsCache.at < ROWS_TTL_MS) {
    return customRowsCache.rows;
  }
  const supabase = db();
  if (!supabase) return []; // Degrade to upstream only.

  const { data, error } = await supabase
    .from("custom_matches")
    .select("*")
    .eq("finished", false)
    .order("kickoff", { ascending: true })
    .limit(120);

  // The board keeps the last good rows through a blip. A fresh read does not:
  // a bet is never struck on rows that could not be re-read.
  if (error || !data) return fresh ? [] : (customRowsCache?.rows ?? []);

  customRowsCache = { at: Date.now(), rows: data as CustomRow[] };
  return customRowsCache.rows;
}

async function loadCustom(fresh?: boolean): Promise<FeedMatch[]> {
  const out: FeedMatch[] = [];

  for (const row of await customRows(fresh)) {
    const clock = matchClock(row.kickoff, row.sport ?? "football");
    if (clock.isOver) continue; // Finished matches drop out of the feed.

    const timeline = row.goal_timeline ?? [];
    const score = clock.isLive ? scoreFromTimeline(timeline, clock) : { home: 0, away: 0 };

    const base = {
      home: Number(row.odds_home),
      draw: Number(row.odds_draw),
      away: Number(row.odds_away),
    };

    // Odds move with the scoreline once the match is running. This is
    // presentational only — live betting is locked, so no ticket is ever
    // struck at a drifted price.
    const live = clock.isLive || row.is_live;
    const shown = live ? driftOdds(base, score, clock.minute) : base;

    const boosted = {
      home: applyBoost(shown.home, row.best_odds),
      draw: applyBoost(shown.draw, row.best_odds),
      away: applyBoost(shown.away, row.best_odds),
    };

    out.push({
      id: `cm_${row.id}`,
      source: "custom",
      league: row.league,
      country: "Pep Stake",
      sport: row.sport ?? "football",
      homeTeam: row.home_team,
      awayTeam: row.away_team,
      homeCrest: row.home_crest,
      awayCrest: row.away_crest,
      kickoff: row.kickoff,
      isLive: live,
      isLocked: live || row.is_locked,
      postponed: false,
      minuteLabel: clock.label,
      scoreHome: live ? score.home : null,
      scoreAway: live ? score.away : null,
      bestOdds: row.best_odds,
      // Operator matches carry the scoreline markets too, fitted to the same
      // 1X2 price so every market on the card agrees with the others.
      markets: fullDerivedMarkets(boosted.home, boosted.draw, boosted.away),
    });
  }

  return out;
}

async function overrideRows(fresh?: boolean): Promise<OverrideRow[]> {
  if (!fresh && overrideRowsCache && Date.now() - overrideRowsCache.at < ROWS_TTL_MS) {
    return overrideRowsCache.rows;
  }
  const supabase = db();
  if (!supabase) return [];

  const { data, error } = await supabase.from("match_overrides").select("*");
  if (error || !data) return fresh ? [] : (overrideRowsCache?.rows ?? []);

  overrideRowsCache = { at: Date.now(), rows: data as OverrideRow[] };
  return overrideRowsCache.rows;
}

async function loadOverrides(fresh?: boolean): Promise<Map<string, OverrideRow>> {
  const out = new Map<string, OverrideRow>();
  for (const o of await overrideRows(fresh)) out.set(o.match_id, o);
  return out;
}


/**
 * One match with its full market set.
 *
 * The board carries only the derived markets, because pricing eighty markets
 * for every fixture on the card would be far too many upstream requests. A
 * details view pulls the real set for that one fixture.
 *
 * Both the details page and bet placement go through here, so a player can
 * never be shown a price the placement endpoint would refuse to honour.
 */
export async function getMatchDetail(
  id: string,
  opts: { fresh?: boolean } = {},
): Promise<FeedMatch | null> {
  const feed = await getFeed(opts);
  const match = feed.find((m) => m.id === id);
  if (!match) return null;

  // Operator-created matches are priced by the operator; there is no upstream
  // book for them, so the derived set is the whole truth.
  if (match.source === "custom") return match;

  // A fallback fixture has no API-Football book to ask for. Its real 1X2 price
  // carries the whole derived board, the same as an unpriced upstream fixture.
  if (isEspnId(id)) {
    const headline = match.markets.find((m) => m.key === "1x2");
    const [h, d, a] = (headline?.prices ?? []).map((p) => p.odds);
    if (!h || !d || !a) return match;
    return { ...match, markets: fullDerivedMarkets(h, d, a) };
  }

  const bookmakers = await fetchFixtureOdds(id);
  const full = buildMarkets(bookmakers);

  // Upstream prices nothing for plenty of smaller fixtures — a Kenyan league
  // match may carry no book at all. Those fell back to the six headline
  // markets and stopped there, with no correct score anywhere on the page.
  // They get the whole derived board instead.
  if (full.length < 2) {
    const headline = match.markets.find((m) => m.key === "1x2");
    const [h, d, a] = (headline?.prices ?? []).map((p) => p.odds);
    if (!h || !d || !a) return match;
    return { ...match, markets: fullDerivedMarkets(h, d, a) };
  }

  // Keep the derived 1X2 if upstream did not price one, so the board and the
  // details page never disagree about the headline market.
  const hasMatchWinner = full.some((m) => m.key === "af1");
  const markets = hasMatchWinner ? full : [...match.markets.filter((m) => m.key === "1x2"), ...full];

  return { ...match, markets };
}
