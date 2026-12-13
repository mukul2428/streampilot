import { decisionFromForm, diffMetadata, parseList, type Metadata } from './review';

const current: Metadata = {
  synopsis: 'Old synopsis.',
  shortSynopsis: 'Old.',
  genres: ['Drama'],
  moods: [],
  tags: ['heist'],
  maturityRating: 'A',
};

describe('review helpers', () => {
  it('parses comma-separated lists without blanks or duplicates', () => {
    expect(parseList(' Thriller, crime,, thriller ,')).toEqual(['Thriller', 'crime']);
    expect(parseList('')).toEqual([]);
  });

  it('diffs the current title against the proposal', () => {
    const diff = diffMetadata(current, { ...current, genres: ['Thriller', 'Crime'] });
    expect(diff.find((d) => d.key === 'genres')).toMatchObject({
      before: 'Drama',
      after: 'Thriller, Crime',
      changed: true,
    });
    expect(diff.filter((d) => d.changed)).toHaveLength(1);
    expect(diffMetadata(current, null).every((d) => !d.changed)).toBe(true);
  });

  it('reads an approval with the edited metadata', () => {
    const form = new FormData();
    for (const [key, value] of Object.entries({
      taskKey: '123',
      decision: 'APPROVE',
      synopsis: ' New. ',
      shortSynopsis: 'Short',
      genres: 'Thriller, Crime',
      moods: 'tense',
      tags: '',
      maturityRating: 'UA13',
      notes: '',
    })) {
      form.set(key, value);
    }
    expect(decisionFromForm(form)).toEqual({
      taskKey: '123',
      decision: 'APPROVE',
      metadata: {
        synopsis: 'New.',
        shortSynopsis: 'Short',
        genres: ['Thriller', 'Crime'],
        moods: ['tense'],
        tags: [],
        maturityRating: 'UA13',
      },
    });
  });

  it('reads a change request with notes and no metadata, and rejects unknown decisions', () => {
    const form = new FormData();
    form.set('taskKey', '123');
    form.set('decision', 'REQUEST_CHANGES');
    form.set('notes', 'Less violence');
    expect(decisionFromForm(form)).toEqual({
      taskKey: '123',
      decision: 'REQUEST_CHANGES',
      notes: 'Less violence',
    });
    form.set('decision', 'MAYBE');
    expect(() => decisionFromForm(form)).toThrow('Unknown decision');
  });
});
