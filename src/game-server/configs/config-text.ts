/**
 * What the dashboard knows about the text of the game server's config files:
 * how lines, rounds and shared files are read, and how passwords are kept from
 * the browser and put back in. Only functions of their arguments, so nothing in
 * here can write a password into a log, a table or an error.
 */
export { effectElsewhere, finalProblems, withOneEnd } from './config-text-checks';
export {
  NamedText,
  RoundProblem,
  changedLines,
  decodeText,
  encodeText,
  hasNul,
  holdsRound,
  importPath,
  importsOf,
  roundProblems,
} from './config-text-lines';
export {
  DraftToStore,
  FilledTexts,
  FormerPasswords,
  KnownValue,
  MarkFor,
  MarkPlace,
  SECRET_SETTINGS,
  SecretChoice,
  SecretEffect,
  StorableDraft,
  TextsToFill,
  fillSecrets,
  hideSecrets,
  marksIn,
  marksOfTyped,
  misplacedMarks,
  passwordsIn,
  secretEffects,
  secretLineCount,
  settleMarks,
  valuesByMark,
  withTodaysMarks,
} from './config-text-secrets';
export { takesBack } from './config-text-takes-back';
