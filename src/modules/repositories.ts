import type { ProfileRepository } from './profile/repository.js';
import type { WordRepository } from './words/repository.js';
import type { StudySessionRepository } from './study/repository.js';
import type { StudySummaryRepository } from './summary/repository.js';

export interface Repositories {
  profiles: ProfileRepository;
  words: WordRepository;
  sessions: StudySessionRepository;
  summaries: StudySummaryRepository;
  close(): void;
}
