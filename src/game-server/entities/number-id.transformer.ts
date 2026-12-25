import { ValueTransformer } from 'typeorm';

/**
 * MySQL's driver hands a bigint over as a string. Change numbers are counted one
 * by one and go to the browser as numbers, so they are numbers in here too.
 */
export const numberId: ValueTransformer = {
  to: (value: unknown) => value,
  from: (value: string | null) => (value === null ? null : Number(value)),
};
