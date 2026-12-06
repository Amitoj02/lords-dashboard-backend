import {
  Brackets,
  NotBrackets,
  ObjectLiteral,
  SelectQueryBuilder,
  WhereExpressionBuilder,
} from 'typeorm';
import { MemberRole, MemberStatus } from '../../common/enums';
import { MERCENARY_RANK_NAME } from '../../ranks/protected-ranks';

/**
 * WHO IS ON THE PUBLIC ROSTER — the one definition (T-0310).
 *
 * A LISTED member appears on the public roster and owns a public profile.
 * Everyone else is UNLISTED and, to an anonymous caller, indistinguishable from
 * a stranger: a plain 404. Every anonymous surface — the roster, a profile, a
 * member's gallery, the avatar proxy, the sitemap and the crawler shell —
 * narrows through {@link whereListed}; the staff roster's "who is hidden?" view
 * narrows through {@link whereUnlisted}. Both are built from the one clause list
 * below, so "hidden from the public" and "shown to staff as hidden" cannot drift.
 *
 * Unlisted, each for its own reason:
 *  - role `Applicant`, status `Pending` — publishing these labels a named person
 *    as "applied and not yet accepted". That is rejection-adjacent information
 *    about someone who has not joined anything yet, and it is not ours to
 *    broadcast.
 *  - role `Mercenary`, or the `Mercenary` rank — a hired sword, not a serving
 *    member of the regiment, so not on its public roll (owner decision, T-0310).
 *    The regiment marks a mercenary in two places that staff set independently:
 *    the role, which the enlistment track decides, and the protected rank that
 *    carries the `@Mercenary` Discord role link. Either one is enough — without
 *    the rank test, a member whose role was never changed would sit on the
 *    public roll with "Mercenary" in the Rank column. Only the public listing is
 *    withdrawn: a mercenary keeps every signed-in capability the matrix grants.
 *  - banned, and currently suspended — disciplinary state. It must not be
 *    inferable from the presence or absence of a page either, which is why a
 *    suspended member 404s exactly like a stranger rather than 410-ing.
 *  - soft-deleted — the row is anonymised in place by the GDPR path and must
 *    never be re-published, nor resurface in a staff list.
 *
 * `suspended_until <= NOW()` counts as NOT suspended: the column is a timestamp,
 * not a status, so a lapsed suspension restores the listing with nothing to run.
 */
export const UNLISTED_ROLES: readonly MemberRole[] = [MemberRole.Applicant, MemberRole.Mercenary];

/** Statuses that keep a member off the public roster. See {@link UNLISTED_ROLES}. */
export const UNLISTED_STATUSES: readonly MemberStatus[] = [MemberStatus.Pending];

/** Which side of the line a staff roster query asks for (`GET /api/members?listing=`). */
export enum PublicListing {
  Listed = 'listed',
  Unlisted = 'unlisted',
}

/**
 * Every clause a member must pass to be listed, EXCEPT soft-deletion.
 *
 * Deletion is held back on purpose: {@link whereUnlisted} negates this group,
 * and an erased account must fall outside both sides rather than land in the
 * "unlisted" one.
 *
 * Every clause is NULL-safe — `role` and `status` are NOT NULL, the two
 * timestamp tests are written with IS NULL, and NOT EXISTS is never UNKNOWN (a
 * member with no rank matches no row, so it is simply true) — so the group is
 * never UNKNOWN and `NOT (...)` is its exact complement: no row falls through a
 * three-valued-logic gap and goes missing from both views.
 *
 * The rank test is a correlated subquery rather than a join, so no caller has
 * to have joined `rank` first. It matches the name the way the ranks module
 * protects it — MySQL's collation is case-insensitive — and the name is
 * protected, so it cannot be renamed out from under this lookup.
 *
 * Parameter names are prefixed because they share one namespace with whatever
 * query this is mixed into.
 */
function listingClauses(alias: string): (qb: WhereExpressionBuilder) => void {
  return (qb) => {
    qb.where(`${alias}.role NOT IN (:...publicListingRoles)`, {
      publicListingRoles: [...UNLISTED_ROLES],
    })
      .andWhere(`${alias}.status NOT IN (:...publicListingStatuses)`, {
        publicListingStatuses: [...UNLISTED_STATUSES],
      })
      .andWhere(
        `NOT EXISTS (SELECT 1 FROM ranks publicListingRank WHERE publicListingRank.id = ${alias}.rankId AND publicListingRank.name = :publicListingRank)`,
        { publicListingRank: MERCENARY_RANK_NAME },
      )
      .andWhere(`${alias}.bannedAt IS NULL`)
      .andWhere(`(${alias}.suspendedUntil IS NULL OR ${alias}.suspendedUntil <= NOW())`);
  };
}

/** Narrow a member query to the members the public roster shows. */
export function whereListed<T extends ObjectLiteral>(
  qb: SelectQueryBuilder<T>,
  alias = 'member',
): SelectQueryBuilder<T> {
  return qb.andWhere(`${alias}.deletedAt IS NULL`).andWhere(new Brackets(listingClauses(alias)));
}

/**
 * Narrow a member query to the members the public roster leaves off — the exact
 * complement of {@link whereListed} among members that still exist.
 */
export function whereUnlisted<T extends ObjectLiteral>(
  qb: SelectQueryBuilder<T>,
  alias = 'member',
): SelectQueryBuilder<T> {
  return qb.andWhere(`${alias}.deletedAt IS NULL`).andWhere(new NotBrackets(listingClauses(alias)));
}
