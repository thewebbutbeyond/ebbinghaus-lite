export type ReviewAction = "ordered" | "shuffle" | "known" | "again" | "undo" | "next";

export type ProgressSummary = {
  mastered: number;
  total: number;
  sessions: number;
  difficulties: string[];
};

export type ReviewProgress = {
  revision: number;
  remaining: number;
  current: number | null;
  canUndo: boolean;
  summary: ProgressSummary;
};

export type ProgressReport = {
  name: string;
  courses: {
    id: string; title: string;
    decks: { title: string; summary: ProgressSummary | null }[];
  }[];
};
