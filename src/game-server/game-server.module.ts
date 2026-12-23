import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../config/configuration';
import { GameServerController } from './game-server.controller';
import { GameServerService } from './game-server.service';
import { GamePanel } from './panel/game-panel';
import { MockGamePanel } from './panel/mock-game-panel';
import { PterodactylGamePanel } from './panel/pterodactyl-game-panel';

/**
 * Operating the regiment's Holdfast server from the dashboard (T-0311). Owns no
 * tables: the hosting panel is the source of truth for everything it shows, and
 * what staff do to it is recorded in the audit log.
 */
@Module({
  controllers: [GameServerController],
  providers: [
    GameServerService,
    {
      // The service asks for the GamePanel abstraction, so nothing outside this
      // factory knows whether a real server is on the other end.
      provide: GamePanel,
      useFactory: (config: ConfigService<AppConfig, true>) => {
        const settings = config.get('gameServer', { infer: true });
        return settings.mock ? new MockGamePanel() : new PterodactylGamePanel(settings);
      },
      inject: [ConfigService],
    },
  ],
})
export class GameServerModule {}
