// The inbox. Don't change this file.
export interface Message {
  id: number;
  from: string;
  subject: string;
  body: string;
}

export const MESSAGES: Message[] = [
  {
    id: 1,
    from: 'Ada',
    subject: 'Engine notes',
    body: 'The analytical engine weaves algebraic patterns.'
  },
  { id: 2, from: 'Grace', subject: 'Found a bug', body: 'There was a moth in relay 70.' },
  { id: 3, from: 'Linus', subject: 'Release plan', body: 'Merge window opens on Monday.' },
  {
    id: 4,
    from: 'Margaret',
    subject: 'Landing checklist',
    body: 'Priority scheduling saved the day.'
  },
  { id: 5, from: 'Dennis', subject: 'Pointer question', body: 'Arrays decay to pointers here.' }
];
