import { Brackets, NotBrackets, ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { MemberRole, MemberStatus } from '../../common/enums';
import { UNLISTED_ROLES, UNLISTED_STATUSES, whereListed, whereUnlisted } from './public-listing';

/**
 * The public-listing rule (T-0310) without a database: the SQL itself is
 * exercised against MySQL by test/public-profile.e2e-spec.ts. What is pinned
 * here is the SHAPE — which members the rule names, that deletion is held
 * outside the negatable group, and that the staff view is the same group negated
 * rather than a second list of clauses that could drift from the first.
 */
type Call = { sql: string; params?: ObjectLiteral };

/** A query builder that records every condition handed to it. */
function recordingQb() {
  const calls: Array<{ condition: string | Brackets; params?: ObjectLiteral }> = [];
  const qb: { andWhere: jest.Mock } = { andWhere: jest.fn() };
  qb.andWhere.mockImplementation((condition: string | Brackets, params?: ObjectLiteral) => {
    calls.push({ condition, params });
    return qb;
  });
  return { qb: qb as unknown as SelectQueryBuilder<ObjectLiteral>, calls };
}

/** Run a Brackets' factory against a recorder and return the clauses it emits. */
function clausesOf(brackets: Brackets): Call[] {
  const emitted: Call[] = [];
  const record = (sql: string, params?: ObjectLiteral) => {
    emitted.push({ sql, params });
    return inner;
  };
  const inner: { where: typeof record; andWhere: typeof record } = {
    where: record,
    andWhere: record,
  };
  brackets.whereFactory(inner as never);
  return emitted;
}

describe('public listing rule', () => {
  it('keeps applicants AND mercenaries off the public roster, and no enrolled rank', () => {
    // The owner's T-0310 decision is the Mercenary entry. Enrolled staff and
    // members must never be caught by the role clause.
    expect([...UNLISTED_ROLES].sort()).toEqual([MemberRole.Applicant, MemberRole.Mercenary].sort());
    for (const role of [
      MemberRole.Owner,
      MemberRole.Admin,
      MemberRole.Moderator,
      MemberRole.Member,
    ]) {
      expect(UNLISTED_ROLES).not.toContain(role);
    }
    expect(UNLISTED_STATUSES).toEqual([MemberStatus.Pending]);
  });

  describe('whereListed', () => {
    it('drops deleted rows and requires every listing clause', () => {
      const { qb, calls } = recordingQb();

      whereListed(qb);

      expect(calls[0].condition).toBe('member.deletedAt IS NULL');
      const group = calls[1].condition as Brackets;
      expect(group).toBeInstanceOf(Brackets);
      expect(group).not.toBeInstanceOf(NotBrackets);

      const clauses = clausesOf(group);
      expect(clauses).toEqual([
        {
          sql: 'member.role NOT IN (:...publicListingRoles)',
          params: { publicListingRoles: [MemberRole.Applicant, MemberRole.Mercenary] },
        },
        {
          sql: 'member.status NOT IN (:...publicListingStatuses)',
          params: { publicListingStatuses: [MemberStatus.Pending] },
        },
        {
          // The rank a mercenary wears, whatever their role says.
          sql: 'NOT EXISTS (SELECT 1 FROM ranks publicListingRank WHERE publicListingRank.id = member.rankId AND publicListingRank.name = :publicListingRank)',
          params: { publicListingRank: 'Mercenary' },
        },
        { sql: 'member.bannedAt IS NULL', params: undefined },
        {
          // A LAPSED suspension lists again with nothing to run.
          sql: '(member.suspendedUntil IS NULL OR member.suspendedUntil <= NOW())',
          params: undefined,
        },
      ]);
    });

    it('honours a non-default alias in every clause', () => {
      const { qb, calls } = recordingQb();

      whereListed(qb, 'm');

      expect(calls[0].condition).toBe('m.deletedAt IS NULL');
      for (const clause of clausesOf(calls[1].condition as Brackets)) {
        expect(clause.sql).toMatch(/(^|[ (=])m\./);
        expect(clause.sql).not.toMatch(/(^|[ (=])member\./);
      }
    });
  });

  describe('whereUnlisted', () => {
    it('is the SAME group negated, with deletion still excluded outside it', () => {
      const listed = recordingQb();
      const unlisted = recordingQb();

      whereListed(listed.qb);
      whereUnlisted(unlisted.qb);

      // An erased account must not surface in the staff list: deletion stays a
      // plain positive filter, never inside the NOT.
      expect(unlisted.calls[0].condition).toBe('member.deletedAt IS NULL');
      const group = unlisted.calls[1].condition as Brackets;
      expect(group).toBeInstanceOf(NotBrackets);
      // Complement by construction — not a hand-maintained second list.
      expect(clausesOf(group)).toEqual(clausesOf(listed.calls[1].condition as Brackets));
    });
  });
});
