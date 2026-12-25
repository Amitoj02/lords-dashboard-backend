/**
 * What the simulated server has in its configs folder. Every password and webhook
 * here is invented. They have the parts the real ones have: comments, settings that
 * are switched off, and shared files read by more than one config.
 */

export const MOCK_START_CONFIG = 'config-main.txt';

const GLOBAL_SETTINGS = `# Shared by every public config. A change here reaches all of them.
server_region europe
network_broadcast_mode Standard

# When a round counts as low, medium or high population
population_low_min_players 30
population_medium_min_players 50
population_high_min_players 100

# Seconds until a lost gun comes back
artillery_fieldgun_respawn_timer 120
artillery_rocketlauncher_respawn_timer 120

map_voting_enabled false
map_voting_duration 15
map_voting_max_choices 3
map_voting_allow_same_map false
map_voting_history_count 3

# Warnings and kicks are posted to the admin channel
discord_webhook_warning_id 100000000000000001
discord_webhook_warning_token not-a-real-webhook-token-warnings
discord_webhook_banmute_id 100000000000000002
discord_webhook_banmute_token not-a-real-webhook-token-bans
`;

const MAIN = `# Public server, runs all week.
# Ask an admin before you change the order of the rounds.
server_name Example Regiment | Public Battles
server_port 20100
steam_communications_port 8700
steam_query_port 27000
server_welcome_message Welcome! Follow your officer and have fun.
server_admin_password not-a-real-password
#server_password not-a-real-join-password
import global-settings.txt
map_rotation_start_randomise false

# Round 1: a small map that works with few players
!map_rotation start
map_name SpanishFarm
game_mode ArmyBattlefield
faction_attacking French
faction_defending British
round_time_minutes 20
reinforcements_per_faction 500
wave_spawn_time_seconds 10
wave_spawn_vehicle_time_seconds 20
spawn_immunity_timer 5
max_player_respawns -1
allow_midround_spawning true
faction_balancing true
faction_balancing_discrepancy_amount 8
allow_faction_switching true
allow_spectating true
minimum_players -1
maximum_players 150
friendly_fire false
friendly_fire_melee_bounce false
damage_split 0
population_verylow_playable true
population_low_playable true
population_medium_playable true
population_high_playable true
!map_rotation end

# Round 2
!map_rotation start
map_name Highlands
game_mode ArmyBattlefield
faction_attacking Prussian
faction_defending French
round_time_minutes 25
reinforcements_per_faction 500
wave_spawn_time_seconds 10
wave_spawn_vehicle_time_seconds 20
spawn_immunity_timer 5
max_player_respawns -1
allow_midround_spawning true
faction_balancing true
faction_balancing_discrepancy_amount 8
allow_faction_switching true
allow_spectating true
minimum_players -1
maximum_players 150
friendly_fire false
friendly_fire_melee_bounce false
damage_split 0
population_verylow_playable true
population_low_playable true
population_medium_playable true
population_high_playable true
!map_rotation end

# Round 3: the siege, with friendly fire on
!map_rotation start
map_name FortChristiana
game_mode ArmySiege
faction_attacking British
faction_defending French
round_time_minutes 25
reinforcements_per_faction 390
wave_spawn_time_seconds 15
wave_spawn_vehicle_time_seconds 20
spawn_immunity_timer 5
max_player_respawns -1
allow_midround_spawning true
faction_balancing true
faction_balancing_discrepancy_amount 8
allow_faction_switching true
allow_spectating true
minimum_players -1
maximum_players 150
friendly_fire true
friendly_fire_melee_bounce false
damage_split 50
population_verylow_playable false
population_low_playable true
population_medium_playable true
population_high_playable true
!map_rotation end

# Round 4: too big for a quiet evening
!map_rotation start
map_name Causeways
game_mode ArmyConquest
faction_attacking British
faction_defending French
round_time_minutes 20
conquest_max_tickets 2500
conquest_tickets_per_capture 150
conquest_tick_reward 1
conquest_ticker_time_seconds 1
conquest_territory_lock_time_seconds 0
wave_spawn_time_seconds 12
wave_spawn_vehicle_time_seconds 20
spawn_immunity_timer 5
max_player_respawns -1
allow_midround_spawning true
faction_balancing true
faction_balancing_discrepancy_amount 8
allow_faction_switching true
allow_spectating true
minimum_players -1
maximum_players 150
friendly_fire false
friendly_fire_melee_bounce false
damage_split 0
population_verylow_playable false
population_low_playable false
population_medium_playable true
population_high_playable true
!map_rotation end
`;

const MELEE_RULES = `# Rules for every melee round on the training server
game_mode MeleeArena
round_time_minutes 10
amount_of_rounds 10
round_spawn_close_timer_seconds 45
round_spawn_close_timer_seconds_between_rounds 15
melee_weapons_only true
friendly_fire false
faction_balancing true
allow_faction_switching true
allow_spectating true
minimum_players -1
maximum_players 60
population_verylow_playable true
population_low_playable true
population_medium_playable true
population_high_playable true
`;

const TRAINING = `# Training server. Recruits get the join password from their officer.
server_name Example Regiment | Training
server_region europe
server_welcome_message Training is on. Listen to the drill sergeant.
server_admin_password not-a-real-password
server_password not-a-real-training-password
network_broadcast_mode Standard
map_rotation_start_randomise false

!map_rotation start
import training/melee-rules.txt
map_name FortArena
map_name_override Bayonet drill
faction_attacking French
faction_defending British
!map_rotation end

!map_rotation start
import training/melee-rules.txt
map_name CastleArena
map_name_override Sword practice
faction_attacking Austrian
faction_defending French
!map_rotation end

!map_rotation start
import training/melee-rules.txt
map_name PalisadeArena
map_name_override Groupfights
faction_attacking Russian
faction_defending Prussian
!map_rotation end

# Last one of the evening
!map_rotation start
import training/melee-rules.txt
map_name GarrisonArena
map_name_override Free for all
faction_attacking Italian
faction_defending British
!map_rotation end
`;

const ROUND_RULES = `# Shared by every event round. Change with care.
game_mode ArmyAssault
reinforcements_per_faction 500
wave_spawn_time_seconds 15
wave_spawn_vehicle_time_seconds 20
spawn_immunity_timer 5
max_player_respawns 1
allow_midround_spawning false
faction_balancing false
allow_faction_switching false
allow_spectating true
minimum_players -1
maximum_players 200
friendly_fire true
friendly_fire_melee_bounce false
damage_split 50
population_verylow_playable true
population_low_playable true
population_medium_playable true
population_high_playable true
rc delayed 600 broadcast All charge at 08:00
`;

const EVENT_NIGHT = `# Friday event. Switch the join password on before the doors open.
server_name Example Regiment | Friday Event
server_welcome_message Welcome to the event! Stay with your line.
server_intro_title Friday Event
server_intro_body Join the side your regiment was given and wait for your officer.
server_admin_password not-a-real-event-password
#server_password not-a-real-join-password
import global-settings.txt
map_rotation_start_randomise false

# Warm-up while people join
!map_rotation start
import event/round-rules.txt
map_name Westmillbrook
faction_attacking French
faction_defending British
round_time_minutes 15
!map_rotation end

# First half
!map_rotation start
import event/round-rules.txt
map_name ArendanRiver
faction_attacking Prussian
faction_defending French
round_time_minutes 25
!map_rotation end

# Second half: same map, sides swapped
!map_rotation start
import event/round-rules.txt
map_name ArendanRiver
faction_attacking French
faction_defending Prussian
round_time_minutes 25
!map_rotation end

!map_rotation start
import event/round-rules.txt
map_name EdenCreek
faction_attacking British
faction_defending French
round_time_minutes 25
!map_rotation end

# Last round before everyone goes home
!map_rotation start
import event/round-rules.txt
map_name FortPierre
faction_attacking Russian
faction_defending Austrian
round_time_minutes 20
!map_rotation end
`;

const DEFAULT = `# Came with the game. Copy this file instead of changing it.
server_name My Holdfast Server
server_region europe
server_port 20100
steam_communications_port 8700
steam_query_port 27000
server_welcome_message Welcome to my new game server!
server_admin_password not-a-real-default-password
#server_password not-a-real-join-password

!map_rotation start
map_name Linburg
game_mode ArmyBattlefield
faction_attacking Prussian
faction_defending French
round_time_minutes 20
reinforcements_per_faction 500
maximum_players 150
!map_rotation end

!map_rotation start
map_name Sharpton
game_mode ArmyBattlefield
faction_attacking French
faction_defending British
round_time_minutes 20
reinforcements_per_faction 500
maximum_players 150
!map_rotation end

!map_rotation start
map_name BlackForest
game_mode ArmyDeathmatch
faction_attacking Russian
faction_defending French
round_time_minutes 15
deathmatch_max_kills 200
maximum_players 150
!map_rotation end

!map_rotation start
map_name RandomWaters
game_mode NavalBattlefield
faction_attacking British
faction_defending French
round_time_minutes 25
maximum_players 80
!map_rotation end
`;

/** Written on Windows, as most of these files are. */
const crlf = (text: string): string => text.replaceAll('\n', '\r\n');

/**
 * At every start the host fills these in for the config that is started, and the
 * lines it touches end differently from the rest.
 */
const asStarted = (text: string): string =>
  text.replace(
    /^((?:maximum_players|server_port|steam_communications_port|steam_query_port) .*)\r$/gm,
    '$1',
  );

/** By path below the configs folder. */
export const MOCK_CONFIG_FILES: Record<string, string> = {
  'config-event-night.txt': crlf(EVENT_NIGHT),
  [MOCK_START_CONFIG]: asStarted(crlf(MAIN)),
  'config-training.txt': crlf(TRAINING),
  'global-settings.txt': crlf(GLOBAL_SETTINGS),
  'serverconfig_default.txt': DEFAULT,
  'event/round-rules.txt': crlf(ROUND_RULES),
  'training/melee-rules.txt': crlf(MELEE_RULES),
};
