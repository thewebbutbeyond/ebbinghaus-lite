import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { start } from "../src/session.ts";
import type { ConceptChapterSummary, ProgressSummary, ReviewAction, ReviewProgress, SessionResult } from "../src/progression.ts";
import type { CourseConcepts, Deck } from "./library.ts";

type Rating = "known" | "again";

type State = {
  updatedAt?: number;
  queue: readonly number[];
  ratings: (Rating | null)[];
  ratingsAt?: Record<number, number>;
  sessions: number;
  firstMastery: number | null;
  session?: SessionResult;
  lastSession: SessionResult | null;
  last: {
    card: number; previous: Rating | null; finished: boolean;
    session?: SessionResult; previousSession?: SessionResult | null;
    previousRatedAt?: number;
  } | null;
};

function initial(deck: Deck): State {
  return { queue: [], ratings: deck.cards.map(() => null), sessions: 0, firstMastery: null, lastSession: null, last: null };
}

function countMastered(state: State): number {
  return state.ratings.filter(rating => rating === "known").length;
}

function readState(json: string): State {
  const state = JSON.parse(json) as State;
  const completed = state.sessions > 0 && (state.queue.length === 0 || state.last?.finished);
  if (state.firstMastery === undefined) {
    state.firstMastery = completed && countMastered(state) === state.ratings.length ? state.sessions : null;
  }
  // A historical first session covered the full deck. Later historical totals
  // cannot be recovered from the latest ratings alone.
  if (state.lastSession === undefined) {
    state.lastSession = completed && state.sessions === 1
      ? { known: countMastered(state), total: state.ratings.length } : null;
  }
  if (!state.session && state.queue.length) {
    if (state.sessions === 0) state.session = { known: countMastered(state), total: state.ratings.length };
    else if (state.last?.finished) state.session = { known: 0, total: state.queue.length };
  }
  return state;
}

function startQueue(state: State, queue: readonly number[]): boolean {
  if (!queue.length) return false;
  state.queue = queue;
  state.session = { known: 0, total: queue.length };
  return true;
}

function advance(deck: Deck, state: State, action: ReviewAction): boolean {
  if (action === "ordered" || action === "shuffle") {
    if (state.queue.length || state.sessions) return false;
    const session = start({ kind: "ready", name: deck.title, cards: deck.cards }, action === "shuffle");
    if (session.kind !== "question") return false;
    return startQueue(state, session.queue);
  }

  if (action === "restart") {
    if (state.queue.length || state.firstMastery === null || countMastered(state) !== deck.cards.length) return false;
    state.last = null;
    return startQueue(state, deck.cards.map((_, index) => index));
  }

  if (action === "next") {
    if (state.queue.length || !state.sessions) return false;
    return startQueue(state, state.ratings.flatMap((rating, index) => rating === "again" ? [index] : []));
  }

  if (action === "undo") {
    const last = state.last;
    if (!last) return false;
    state.ratings[last.card] = last.previous;
    state.session = last.session;
    if (state.ratingsAt) {
      if (last.previousRatedAt === undefined) delete state.ratingsAt[last.card];
      else state.ratingsAt[last.card] = last.previousRatedAt;
    }
    if (last.finished) {
      if (state.firstMastery === state.sessions) state.firstMastery = null;
      state.sessions--;
      state.lastSession = last.previousSession ?? null;
      state.queue = [last.card];
    } else {
      state.queue = [last.card, ...state.queue];
    }
    state.last = null;
    return true;
  }

  const card = state.queue[0];
  if (card === undefined) return false;
  state.queue = state.queue.slice(1);
  const finished = state.queue.length === 0;
  state.last = {
    card, previous: state.ratings[card]!, finished,
    session: state.session, previousSession: state.lastSession,
    previousRatedAt: state.ratingsAt?.[card],
  };
  state.ratings[card] = action;
  const ratedAt = Date.now();
  (state.ratingsAt ??= {})[card] = ratedAt;
  if (state.session && action === "known") state.session = { ...state.session, known: state.session.known + 1 };
  if (finished) {
    state.sessions++;
    state.lastSession = state.session ? { ...state.session, completedAt: ratedAt } : null;
    state.session = undefined;
    if (state.firstMastery === null && countMastered(state) === deck.cards.length) state.firstMastery = state.sessions;
  }
  return true;
}

function summarize(deck: Deck, state: State): ProgressSummary {
  const difficulties: string[] = [];
  for (const [index, rating] of state.ratings.entries()) {
    if (rating === "again") difficulties.push(deck.cards[index]!.question);
  }
  const sessions = state.firstMastery ?? state.sessions;
  return {
    mastered: countMastered(state), total: deck.cards.length, sessions, difficulties,
    firstMastery: state.firstMastery, revisions: state.sessions - sessions, lastSession: state.lastSession,
  };
}

function snapshot(deck: Deck, state: State, revision: number): ReviewProgress {
  return {
    revision,
    remaining: state.queue.length,
    current: state.queue[0] ?? null,
    canUndo: state.last !== null,
    summary: summarize(deck, state),
  };
}

export function openProgress(dataDir: string) {
  const dir = join(dataDir, "progress");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(join(dir, "progress.sqlite3"));
  database.exec(`
    PRAGMA busy_timeout = 500;
    CREATE TABLE IF NOT EXISTS deck_progress (
      account TEXT NOT NULL, course TEXT NOT NULL, deck TEXT NOT NULL,
      fingerprint TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY (account, course, deck)
    ) STRICT;
  `);
  const read = database.prepare(`
    SELECT fingerprint, revision, state FROM deck_progress WHERE account = ? AND course = ? AND deck = ?
  `);
  const write = database.prepare(`
    INSERT INTO deck_progress (account, course, deck, fingerprint, revision, state)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (account, course, deck) DO UPDATE SET revision = excluded.revision, state = excluded.state
    WHERE fingerprint = excluded.fingerprint AND revision = excluded.revision - 1
  `);

  function load(account: string, course: string, deck: Deck): { state: State; revision: number } | null {
    const row = read.get(account, course, deck.id) as
      { fingerprint: string; revision: number; state: string } | undefined;
    if (!row) return { state: initial(deck), revision: 0 };
    if (row.fingerprint !== deck.fingerprint) return null;
    return { state: readState(row.state), revision: row.revision };
  }

  return {
    close: () => database.close(),
    summary(account: string, course: string, deck: Deck): ProgressSummary | null {
      const record = load(account, course, deck);
      return record && summarize(deck, record.state);
    },
    activity(account: string, course: string, deck: Deck) {
      const record = load(account, course, deck);
      if (!record?.revision) return null;
      const { state } = record;
      return {
        remaining: state.queue.length,
        toReview: state.ratings.filter(rating => rating === "again").length,
        mastered: countMastered(state), total: deck.cards.length,
        updatedAt: state.updatedAt ?? Object.values(state.ratingsAt ?? {}).reduce(
          (latest, date) => Math.max(latest, date), state.lastSession?.completedAt ?? 0),
      };
    },
    cardsToReview(account: string, course: string, deck: Deck) {
      const record = load(account, course, deck);
      return record && deck.cards.filter((_, index) => record.state.ratings[index] === "again")
        .map(({ question, answer }) => ({ question, answer }));
    },
    conceptChapters(account: string, course: string, { overview, chapters }: CourseConcepts): ConceptChapterSummary[] {
      const overall = load(account, course, overview)?.state;
      return chapters.map(({ deck, groups }) => {
        const chapter = groups.length ? load(account, course, deck)?.state : undefined;
        const concepts = groups.map(({ id, title, cards }) => {
          let mastered = 0;
          const difficulties: string[] = [];
          for (const { index, overviewIndex } of cards) {
            const chapterRating = chapter?.ratings[index];
            const overallRating = overall?.ratings[overviewIndex];
            const chapterDate = chapter?.ratingsAt?.[index] ?? 0;
            const overallDate = overall?.ratingsAt?.[overviewIndex] ?? 0;
            // Historical answers have no dates. A chapter answer takes precedence when dates tie.
            const rating = !chapterRating || (overallRating && overallDate > chapterDate) ? overallRating : chapterRating;
            if (rating === "known") mastered++;
            if (rating === "again") difficulties.push(deck.cards[index]!.question);
          }
          return { id, title, mastered, total: cards.length, difficulties };
        });
        return { id: deck.id, title: deck.title, concepts };
      });
    },
    review(account: string, course: string, deck: Deck, command?: { action: ReviewAction; revision: number }):
      { progress: ReviewProgress | null; conflict: boolean } {
      const record = load(account, course, deck);
      if (!record) return { progress: null, conflict: true };
      const { state, revision } = record;
      if (!command) return { progress: snapshot(deck, state, revision), conflict: false };
      if (command.revision !== revision || !advance(deck, state, command.action)) {
        return { progress: snapshot(deck, state, revision), conflict: true };
      }
      state.updatedAt = Date.now();
      const result = write.run(account, course, deck.id, deck.fingerprint, revision + 1, JSON.stringify(state));
      if (!result.changes) {
        const latest = load(account, course, deck);
        return { progress: latest && snapshot(deck, latest.state, latest.revision), conflict: true };
      }
      return { progress: snapshot(deck, state, revision + 1), conflict: false };
    },
  };
}
