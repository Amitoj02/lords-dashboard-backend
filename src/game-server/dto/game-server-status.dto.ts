import { ApiProperty } from '@nestjs/swagger';
import {
  GameServerAvailability,
  GameServerCondition,
  GameServerPowerSignal,
  GameServerState,
} from '../../common/enums';
import { GameServerConfigDto } from '../configs/dto/config-start.dto';
import { PanelSnapshot } from '../panel/game-panel';
import { PlayersOnline } from '../players/player-feed';
import { PlayersOnlineDto } from './players-online.dto';

/**
 * Everything the Game Server page draws.
 *
 * It carries which controls the SERVER can take right now, but not whether the
 * CALLER may use them: capabilities already reach the SPA through `/auth/me`, and
 * each endpoint checks its own.
 */
export class GameServerStatusDto {
  @ApiProperty({ enum: GameServerAvailability }) availability: GameServerAvailability;
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'Why the server cannot be seen, worded for the reader. Null when it can.',
  })
  problem: string | null;

  @ApiProperty({ nullable: true, type: String }) name: string | null;
  @ApiProperty({ nullable: true, type: String, description: 'ip:port, as players join it' })
  address: string | null;
  @ApiProperty({ enum: GameServerCondition, nullable: true }) condition: GameServerCondition | null;
  @ApiProperty({
    enum: GameServerState,
    nullable: true,
    description: 'Null while there is no process to describe, e.g. during an install',
  })
  state: GameServerState | null;
  @ApiProperty({
    description: 'False when the live feed is down and `state` may be ~20 seconds behind',
  })
  live: boolean;

  @ApiProperty({
    enum: GameServerPowerSignal,
    isArray: true,
    description: 'The signals the server can take in its current state',
  })
  availableSignals: GameServerPowerSignal[];
  @ApiProperty() canReinstall: boolean;

  @ApiProperty({ nullable: true, type: Number }) uptimeMs: number | null;
  @ApiProperty({ nullable: true, type: Number, description: '100 per core' })
  cpuPercent: number | null;
  @ApiProperty({ nullable: true, type: Number, description: 'Null means no limit' })
  cpuLimitPercent: number | null;
  @ApiProperty({ nullable: true, type: Number }) memoryBytes: number | null;
  @ApiProperty({ nullable: true, type: Number }) memoryLimitBytes: number | null;
  @ApiProperty({ nullable: true, type: Number }) diskBytes: number | null;
  @ApiProperty({ nullable: true, type: Number }) diskLimitBytes: number | null;
  @ApiProperty({ nullable: true, type: Number }) networkRxBytes: number | null;
  @ApiProperty({ nullable: true, type: Number }) networkTxBytes: number | null;

  @ApiProperty({
    nullable: true,
    type: PlayersOnlineDto,
    description: 'Null unless the server is running and publishes its numbers',
  })
  players: PlayersOnlineDto | null;

  @ApiProperty({
    nullable: true,
    type: GameServerConfigDto,
    description:
      'What the next start reads. Null until the first look at the config files is over.',
  })
  config: GameServerConfigDto | null;

  static from(
    snapshot: PanelSnapshot,
    config: GameServerConfigDto | null,
    players: PlayersOnline | null,
  ): GameServerStatusDto {
    const { details, reading, live } = snapshot;
    return {
      availability: GameServerAvailability.Available,
      problem: null,
      name: details.name,
      address: details.address,
      condition: details.condition,
      state: reading?.state ?? null,
      live,
      availableSignals: availableSignals(snapshot),
      canReinstall: acceptsCommands(snapshot),
      uptimeMs: reading?.uptimeMs ?? null,
      cpuPercent: reading?.cpuPercent ?? null,
      cpuLimitPercent: details.cpuLimitPercent,
      memoryBytes: reading?.memoryBytes ?? null,
      memoryLimitBytes: details.memoryLimitBytes,
      diskBytes: reading?.diskBytes ?? null,
      diskLimitBytes: details.diskLimitBytes,
      networkRxBytes: reading?.networkRxBytes ?? null,
      networkTxBytes: reading?.networkTxBytes ?? null,
      // The number is a little older than the state, and nobody is on a server that is off.
      players: reading?.state === GameServerState.Running ? players : null,
      config,
    };
  }

  /** The server cannot be seen: nothing about it is known, and nothing is offered. */
  static unseen(
    availability: GameServerAvailability.NotConfigured | GameServerAvailability.Unavailable,
    problem: string,
    config: GameServerConfigDto | null,
  ): GameServerStatusDto {
    return {
      availability,
      problem,
      name: null,
      address: null,
      condition: null,
      state: null,
      live: false,
      availableSignals: [],
      canReinstall: false,
      uptimeMs: null,
      cpuPercent: null,
      cpuLimitPercent: null,
      memoryBytes: null,
      memoryLimitBytes: null,
      diskBytes: null,
      diskLimitBytes: null,
      networkRxBytes: null,
      networkTxBytes: null,
      players: null,
      config,
    };
  }
}

/** After a failed REinstall the panel still takes orders; after a failed first
 * install, and in every other condition, it refuses them all. */
export function acceptsCommands({ details }: PanelSnapshot): boolean {
  return (
    details.condition === GameServerCondition.Ready ||
    details.condition === GameServerCondition.ReinstallFailed
  );
}

/**
 * Which power buttons are live, by the same rules as the panel's own page:
 *
 *   | State    | Start | Restart | Stop         |
 *   | -------- | ----- | ------- | ------------ |
 *   | offline  | yes   | yes     |              |
 *   | starting |       | yes     | yes          |
 *   | running  |       | yes     | yes          |
 *   | stopping |       | yes     | becomes Kill |
 *
 * Observed on that page, state by state, rather than assumed. The table lives
 * here and not in the SPA so that what is offered and what is accepted cannot
 * drift apart. It matters most for Kill, which can corrupt data and is only
 * offered for a server that has been asked to stop and has not.
 */
export function availableSignals(snapshot: PanelSnapshot): GameServerPowerSignal[] {
  if (!acceptsCommands(snapshot) || !snapshot.reading) return [];
  switch (snapshot.reading.state) {
    case GameServerState.Offline:
      return [GameServerPowerSignal.Start, GameServerPowerSignal.Restart];
    case GameServerState.Starting:
    case GameServerState.Running:
      return [GameServerPowerSignal.Restart, GameServerPowerSignal.Stop];
    case GameServerState.Stopping:
      return [GameServerPowerSignal.Restart, GameServerPowerSignal.Kill];
  }
}
