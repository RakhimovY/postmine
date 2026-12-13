export const CREDIT_UNIT_SCALE = BigInt("1000000");
export const INT64_MAX = BigInt("9223372036854775807");
export const INT64_MIN = -BigInt("9223372036854775808");

function assertInt64(value: bigint): bigint {
  if (value < INT64_MIN || value > INT64_MAX) {
    throw new RangeError('ai_credit_int64_overflow');
  }
  return value;
}


export function checkedAddInt64(left: bigint, right: bigint): bigint {
  return assertInt64(left + right);
}




