import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppConfig } from '../config/configuration';
import { ConfigLibraryService } from './configs/config-library.service';
import { ConfigLiveService } from './configs/config-live.service';
import { ConfigStoreService } from './configs/config-store.service';
import { GameConfigsController } from './configs/game-configs.controller';
import { GameConfigsService } from './configs/game-configs.service';
import { GameConfigChange } from './entities/game-config-change.entity';
import { GameConfigFile } from './entities/game-config-file.entity';
import { GameConfigVersion } from './entities/game-config-version.entity';
import { GameServerController } from './game-server.controller';
import { GameServerService } from './game-server.service';
import { GamePanel } from './panel/game-panel';
import { MockGamePanel } from './panel/mock-game-panel';
import { PterodactylGamePanel } from './panel/pterodactyl-game-panel';

/**
 * Operating the regiment's Holdfast server from the dashboard (T-0311). The
 * hosting panel is the source of truth for the server itself, and what staff do to
 * it is recorded in the audit log. The only tables belong to the config files:
 * their drafts and every text they ever had.
 */
@Module({
  imports: [TypeOrmModule.forFeature([GameConfigFile, GameConfigChange, GameConfigVersion])],
  controllers: [GameServerController, GameConfigsController],
  providers: [
    GameServerService,
    GameConfigsService,
    ConfigLiveService,
    ConfigLibraryService,
    ConfigStoreService,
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
