import { ValidateBy } from 'class-validator';

/** An object used as a lookup table, with every value checked. */
export function IsRecordOf(accepts: (value: unknown) => boolean): PropertyDecorator {
  return ValidateBy({
    name: 'isRecordOf',
    validator: {
      validate: (value: unknown) =>
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        Object.values(value).every(accepts),
      defaultMessage: () => '$property has a value that is not allowed',
    },
  });
}
