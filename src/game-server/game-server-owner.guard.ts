import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { AuthenticatedUser } from '../auth/types/authenticated-user.interface';
import { ConfigLiveService } from './configs/config-live.service';

/**
 * An installation has one game server, and it belongs to one regiment. Capabilities are handed
 * out per regiment, so they alone would let the staff of every other one stop it.
 */
@Injectable()
export class GameServerOwnerGuard implements CanActivate {
  constructor(private readonly configs: ConfigLiveService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const user = context.switchToHttp().getRequest<Request>().user as AuthenticatedUser | undefined;
    if (user && user.regimentId === (await this.configs.regimentId())) return true;
    throw new ForbiddenException('The game server belongs to another regiment.');
  }
}
