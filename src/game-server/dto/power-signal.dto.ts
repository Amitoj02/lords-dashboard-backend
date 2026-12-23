import { ApiProperty } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';
import { GameServerPowerSignal } from '../../common/enums';

/** Body for POST /api/game-server/power. */
export class PowerSignalDto {
  @ApiProperty({
    enum: GameServerPowerSignal,
    description: 'Must be one of the `availableSignals` in the current status, or it is a 409.',
  })
  @IsEnum(GameServerPowerSignal)
  signal: GameServerPowerSignal;
}
