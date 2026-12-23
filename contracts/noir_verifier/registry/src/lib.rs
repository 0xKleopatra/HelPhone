#![no_std]
use soroban_sdk::{contract, contractimpl, contracttype, BytesN, Env};

/// Immutable on-chain anchor for a ZK fast-path proof-bundle commitment.
///
/// The commitment is the SHA-256 digest of the canonical ordered bundle
/// (see `canonicalBundleBytes` in `src/lib/zkDispatch.js`). Anchoring records
/// the digest and its dispatch metadata so a later background aggregation job
/// can prove it folded exactly the bundle that was dispatched. This contract
/// does not verify proofs; `noir_verifier` verifies each inner UltraHonk proof.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CommitmentRecord {
    pub proof_count: u32,
    pub incident_id: u64,
    pub min_level: u32,
    pub now_epoch: u64,
    pub anchored_at: u64,
}

#[contracttype]
pub enum DataKey {
    Commitment(BytesN<32>),
}

#[contract]
pub struct BundleCommitmentRegistry;

#[contractimpl]
impl BundleCommitmentRegistry {
    /// Anchor a bundle commitment once. Re-anchoring the same digest returns
    /// the existing record without changing it (immutable first-wins anchor).
    pub fn anchor(
        env: Env,
        commitment: BytesN<32>,
        proof_count: u32,
        incident_id: u64,
        min_level: u32,
        now_epoch: u64,
    ) -> CommitmentRecord {
        let key = DataKey::Commitment(commitment);
        if let Some(existing) = env.storage().persistent().get::<_, CommitmentRecord>(&key) {
            return existing;
        }
        let record = CommitmentRecord {
            proof_count,
            incident_id,
            min_level,
            now_epoch,
            anchored_at: env.ledger().timestamp(),
        };
        env.storage().persistent().set(&key, &record);
        record
    }

    pub fn get(env: Env, commitment: BytesN<32>) -> Option<CommitmentRecord> {
        env.storage()
            .persistent()
            .get(&DataKey::Commitment(commitment))
    }

    pub fn has(env: Env, commitment: BytesN<32>) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::Commitment(commitment))
    }
}
