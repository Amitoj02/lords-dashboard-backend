import { ConfigLine } from './config-text-lines';

/** Settings whose values are texts for players, and commands for the console. */
const TAKES_ANY_WORDS: ReadonlySet<string> = new Set([
  'server_name',
  'server_welcome_message',
  'server_intro_title',
  'server_intro_body',
  'server_autorestart_broadcasted_message',
  'server_autoshutdown_broadcasted_message',
  'map_name_override',
  'rc',
]);
const IS_FOR_MODS = /^(?:load_mod|mods?_)/;

/** Settings whose values are names of maps, modes, sides, classes, ships and regions. */
const TAKES_GAME_NAMES: ReadonlySet<string> = new Set([
  'map_name',
  'game_mode',
  'map_voting_gameplay_modes',
  'server_region',
  'faction_attacking',
  'faction_defending',
  'exclusive_modded_uniforms',
  'spawn_override',
  'objects_override',
  'fol_class',
  'firearm_ammo_override',
  'weapon_class_ammo_override',
  'starting_weapons_override',
  'starting_weapons_bayonet_enabled',
  'starting_weapons_selection_override',
  'ships_spawn',
  'ships_spawn_detail_override',
  'ships_health_detail_override',
]);

/**
 * Those names in lower case, as the editor in the browser knows them. The tests of both compare their
 * list with `names` in `hidden-parts.json`. Without the short ones, because a password that is as short
 * is never looked for in other lines. When a new map is missing here, a password that is also its name
 * hides it in the rounds. That is a nuisance and gives nothing away.
 */
export const GAME_NAMES: ReadonlySet<string> = new Set(
  `
  alkimarpyramids allied aluddinruins ancientplains antiquity aramerican arbritish archipelago
  arendanriver arinvasion armyassault armybattlefield armyconquest armydeathmatch
  armyinfantryofficer armylineinfantry armylineinfantry2 armysiege aroffensive aspern
  aunbyvalley australia austrian autumnwatch avignon bagpiper balamorbay berktongreen
  blackforest bonniecrags brazil brigsloop13gun british bucklandbanks campsalamanca cannoneer
  canyon caribbean carpenter castlearena causeways central champsdambre charleville coastalsiege
  coastguard convoy coppervalley costarelitto countryside crosshills crossroads
  cuirassierdragoon custommap custommapnaval customs dedborgexpanse desertplains
  desertplainssmall desertruins domontgardens dragoon drillgrounds drummer dutchcanals edencreek
  ernestridge estate europe fadastrath fausbergforest flagbearer fortalfarid fortarena
  fortchristiana fortdarial fortimraan fortnational fortpierre fortsalettes fortschwarz
  fortwilly fortwinston foxhole french freurlund frigate50gun frontlinesoffensive garrisonarena
  glacier grassyplains grassyplainsii grassyplainsiii grassyplainsiv grassyplainsv grenadier
  gunboat haroutiislands heartmound heroeslanding highlands hillsoftyrol hudreemarsh hussar
  invasion islandplains isleofwake italian junction kinggeorge kinglylakes kingsmanbay
  lamarshfen lightinfantry linburg lindisfarne lisartvalley lochglen mansion marquette
  martellotower meleearena modmap montepilleronepass musician navalassault navalbattlefield
  navalcaptain navalmarine navalsailor navalsailor2 norstengorge offensive overthetop
  palisadearena pinefieldmarsh polarwoods portnile prussian randomwaters ravenstone redtides
  requiem rifleman rocketboat rocketeer russia russian ryhallvale sacredarena sacredvalley
  sacrifice sapper schooner2gun schooner8gun sergeant sharpton shellshock snowyplains
  snowyplainsii snowyplainsiii snowyplainsiv snowyplainssmall snowyplainsv southkorea
  southseacastle spanishfarm stalemate stpeters surgeon teacsaisle traininggrounds tropics
  usaeast usawest vanoiseheights vestiges wasteland watchtowerarena westmillbrook
  `
    .trim()
    .split(/\s+/),
);

/** Whether people write words of their own there, which can hold a password. */
export function takesAnyWords({ name }: ConfigLine): boolean {
  return TAKES_ANY_WORDS.has(name) || IS_FOR_MODS.test(name);
}

export function takesGameNames({ name }: ConfigLine): boolean {
  return TAKES_GAME_NAMES.has(name);
}

export function isGameName(word: string): boolean {
  return GAME_NAMES.has(word.toLowerCase());
}
