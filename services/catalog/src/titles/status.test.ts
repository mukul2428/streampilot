import { DomainError } from '@streampilot/nest-kit';
import { assertTransition, STATUS_TRANSITIONS } from './status';
import { connectionSettings } from '../prisma.service';

describe('status transitions', () => {
  it('follows the approval workflow', () => {
    expect(() => {
      assertTransition('DRAFT', 'IN_REVIEW');
    }).not.toThrow();
    expect(() => {
      assertTransition('IN_REVIEW', 'PUBLISHED');
    }).not.toThrow();
  });

  it('refuses shortcuts past review', () => {
    expect(() => {
      assertTransition('DRAFT', 'PUBLISHED');
    }).toThrow(DomainError);
    expect(() => {
      assertTransition('REJECTED', 'PUBLISHED');
    }).toThrow('cannot move to PUBLISHED');
  });

  it('only reaches PUBLISHED from IN_REVIEW', () => {
    const sources = Object.entries(STATUS_TRANSITIONS)
      .filter(([, targets]) => targets.includes('PUBLISHED'))
      .map(([source]) => source);
    expect(sources).toEqual(['IN_REVIEW']);
  });
});

describe('connectionSettings', () => {
  it('splits the schema off the URL', () => {
    expect(
      connectionSettings('postgresql://u:p@db:5432/catalog?schema=catalog&sslmode=require'),
    ).toEqual({
      connectionString: 'postgresql://u:p@db:5432/catalog?sslmode=require',
      schema: 'catalog',
    });
    expect(connectionSettings('postgresql://u:p@db:5432/catalog').schema).toBe('public');
  });

  it('refuses a schema name that could inject SQL', () => {
    expect(() => connectionSettings('postgresql://u@db/c?schema=x;drop')).toThrow(
      'Invalid database schema',
    );
  });
});
