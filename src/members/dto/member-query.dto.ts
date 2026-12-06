import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsOptional } from 'class-validator';
import { IsShortId } from '../../common/ids/short-id';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { MemberRole, MemberStatus } from '../../common/enums';
import { PublicListing } from '../public/public-listing';

/**
 * Query params for the roster list endpoint. Extends the shared pagination DTO
 * (page/limit/search) with roster-specific filters. `search` is a case-insensitive
 * LIKE across member name, in-game name and the linked Discord tag.
 */
export class MemberQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    enum: MemberRole,
    description: 'Filter by member role',
  })
  @IsOptional()
  @IsEnum(MemberRole)
  role?: MemberRole;

  @ApiPropertyOptional({
    enum: MemberStatus,
    description: 'Filter by member status',
  })
  @IsOptional()
  @IsEnum(MemberStatus)
  status?: MemberStatus;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Filter by rank id',
  })
  @IsOptional()
  @IsShortId()
  rankId?: string;

  /**
   * Which side of the public roster's line to return (T-0310). The roster is
   * where staff moderate members, and it is public — so it cannot show a member
   * the public site hides. `unlisted` is how the staff view finds them, built
   * from the very clauses the public endpoints apply (`public-listing.ts`), so
   * the two lists are complements and a member is never in both or in neither.
   */
  @ApiPropertyOptional({
    enum: PublicListing,
    description:
      '`listed`: only members the public roster shows. `unlisted`: only the ones it leaves ' +
      'off — applicants, pending, mercenaries, banned and currently suspended members. Omit ' +
      'for everyone.',
  })
  @IsOptional()
  @IsEnum(PublicListing)
  listing?: PublicListing;
}
