export interface Profile {
  bookId: number;
  bookIntroduction: string | null;
  learningRoute: string | null;
  wordOrder: number[] | null;
  bookRevision: number;
  dailyNew: number;
  dailyReview: number;
}

export type PreparationSnapshot = Pick<Profile, 'bookId' | 'bookRevision' | 'wordOrder' | 'dailyNew' | 'dailyReview'>;
