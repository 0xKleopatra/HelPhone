import { StrKey } from "@stellar/stellar-sdk";

/** BN254 scalar field prime, the modulus of a Noir `Field`. */
export const BN254_FIELD_PRIME =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/**
 * Field encoding of a Stellar account, the circuit's `recipient_address`
 * public input: the 32-byte ed25519 key read big-endian, reduced mod the BN254
 * prime. Contract (C…), muxed (M…) and malformed addresses throw.
 *
 * Vectors: test/fixtures/zk-address-vectors.json (also in circuits/src/main.nr).
 */
export function addressToField(stellarAddress: string): string {
  if (!StrKey.isValidEd25519PublicKey(stellarAddress)) {
    throw new Error("Invalid Stellar account address for the ZK proof.");
  }
  let value = 0n;
  for (const byte of StrKey.decodeEd25519PublicKey(stellarAddress)) {
    value = (value << 8n) | BigInt(byte);
  }
  return String(value % BN254_FIELD_PRIME);
}
