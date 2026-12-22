// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { StrKey } from '@stellar/stellar-sdk'
import { addressToField } from '../src/lib/zkAddress'
import golden from './fixtures/zk-address-vectors.json'

describe('recipient address field encoding', () => {
  it.each(golden.vectors)('matches the golden vector: $name', ({ address, publicKeyHex, field }) => {
    expect(StrKey.decodeEd25519PublicKey(address).toString('hex')).toBe(publicKeyHex)
    expect(addressToField(address)).toBe(field)
  })

  it('rejects anything that is not an account address', () => {
    const [{ address }] = golden.vectors
    const badChecksum = `${address.slice(0, -1)}${address.endsWith('A') ? 'B' : 'A'}`
    const contract = StrKey.encodeContract(Buffer.alloc(32, 1))
    for (const bad of ['', 'GINVALID', badChecksum, contract, address.toLowerCase()]) {
      expect(() => addressToField(bad)).toThrow('Invalid Stellar account address')
    }
  })
})
