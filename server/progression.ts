import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { start } from "../src/session.ts";
import type { ProgressSummary, ReviewAction, ReviewProgress } from "../src/progression.ts";
import type { Deck } from "./library.ts";

type Rating = "known" | "again";

type State = {
  queue: readonly number[];
  ratings: (Rating | null)[];
  sessions: number;
  last: { card: number; previous: Rating | null; finished: boolean } | null;
};

function initial(deck: Deck): State {
  return { queue: [], ratings: deck.cards.map(() => null), sessions: 0, last: null };
}

function advance(deck: Deck, state: State, action: ReviewAction): boolean {
  if (action === "ordered" || action === "shuffle") {
    if (state.queue.length || state.sessions) return false;
    const session = start({ kind: "ready", name: deck.title, cards: deck.cards }, action === "shuffle");
    if (session.kind !== "question") return false;
    state.queue = session.queue;
    return true;
  }

  if (action === "next") {
    if (state.queue.length || !state.sessions) return false;
    state.queue = state.ratings.flatMap((rating, index) => rating === "again" ? [index] : []);
    return state.queue.length > 0;
  }

  if (action === "undo") {
    const last = state.last;
    if (!last) return false;
    state.ratings[last.card] = last.previous;
    if (last.finished) {
      state.sessions--;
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
  state.last = { card, previous: state.ratings[card]!, finished };
  state.ratings[card] = action;
  if (finished) state.sessions++;
  return true;
}

function summarize(deck: Deck, state: State): ProgressSummary {
  let mastered = 0;
  const difficulties: string[] = [];
  for (const [index, rating] of state.ratings.entries()) {
    if (rating === "known") mastered++;
    if (rating === "again") difficulties.push(deck.cards[index]!.question);
  }
  return { mastered, total: deck.cards.length, sessions: state.sessions, difficulties };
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
    return { state: JSON.parse(row.state) as State, revision: row.revision };
  }

  return {
    close: () => database.close(),
    summary(account: string, course: string, deck: Deck): ProgressSummary | null {
      const record = load(account, course, deck);
      return record && summarize(deck, record.state);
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
      const result = write.run(account, course, deck.id, deck.fingerprint, revision + 1, JSON.stringify(state));
      if (!result.changes) {
        const latest = load(account, course, deck);
        return { progress: latest && snapshot(deck, latest.state, latest.revision), conflict: true };
      }
      return { progress: snapshot(deck, state, revision + 1), conflict: false };
    },
  };
}
