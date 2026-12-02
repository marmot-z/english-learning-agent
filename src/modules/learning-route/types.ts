export interface RouteWord {
  topicId: number;
  word: string;
  means: string;
}

export interface RouteResult {
  rationale: string;
  topicIds: number[];
}

export type RoutePlanner = (input: {
  bookName: string;
  bookIntroduction: string;
  words: RouteWord[];
  signal: AbortSignal;
}) => Promise<RouteResult>;
