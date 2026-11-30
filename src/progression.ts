export type ReviewAction = "ordered" | "shuffle" | "known" | "again" | "undo" | "next" | "restart";

export type SessionResult = { known: number; total: number; completedAt?: number };

export type ProgressSummary = {
  mastered: number;
  total: number;
  sessions: number;
  firstMastery: number | null;
  revisions: number;
  lastSession: SessionResult | null;
  difficulties: string[];
};

export type ReviewProgress = {
  revision: number;
  remaining: number;
  current: number | null;
  canUndo: boolean;
  summary: ProgressSummary;
};

export type DeckActivity = {
  courseId: string; courseTitle: string; deckId: string; title: string;
  remaining: number; toReview: number; mastered: number; total: number; updatedAt: number;
};

export type StudentActivity = DeckActivity & { studentId: string; studentName: string };

export type ConceptSummary = {
  id: string;
  title: string;
  mastered: number;
  total: number;
  difficulties: string[];
};

export type ConceptChapterSummary = {
  id: string;
  title: string;
  concepts: ConceptSummary[];
};

export type ProgressReport = {
  name: string;
  courses: {
    id: string; title: string;
    decks: { id: string; title: string; summary: ProgressSummary | null }[];
    conceptChapters?: ConceptChapterSummary[];
  }[];
};
