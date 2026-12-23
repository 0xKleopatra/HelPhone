import { useState, useEffect, useCallback } from "react";
import { Link } from "react-router-dom";
import { StellarWalletsKit } from "@creit-tech/stellar-wallets-kit/sdk";
import { KitEventType } from "@creit-tech/stellar-wallets-kit/types";
import useDocumentTitle from "../lib/useDocumentTitle";
import { TreasuryPanel, OracleQuoteForm } from "../components/TreasuryPanel";
import {
  getAegisCampaignBalance,
  getAegisPayoutAmount,
  getAegisIsClaimed,
  claimAid,
  fundZone,
  getZonePrivacyPolicy,
  getTreasurySnapshot,
  getOracleQuote,
  sanitizeWalletAddress,
  buildLocationProofZone,
  getSustainabilityStats,
  getZonePrivacyPolicy,
  validateAegisZone,
  executeGrantCascade,
} from "../lib/contract";
import { buildCampaignZone } from "../lib/privacy";
import {
  generateLocationProof,
  buildHumanityPublicInputsBytes,
} from "../lib/zk";

function sanitizeAddress(raw) {
  if (typeof raw !== "string") return "";
  const addr = raw.trim();
  if (!/^G[A-Z2-7]{55}$/.test(addr)) return "";
  return addr;
}

const STROOPS = 10_000_000;

function formatTokens(stroops) {
  return stroops != null ? (stroops / STROOPS).toFixed(2) : "—";
}

/** #587 — open source dependency funding from the DAO sustainability reserve. */
export function SustainabilityPanel({ stats }) {
  const label = {
    fontSize: "9px",
    letterSpacing: "1px",
    color: "rgba(242,236,220,0.72)",
    marginBottom: "4px",
  };
  const tile = {
    padding: "12px",
    borderRadius: "10px",
    background: "rgba(255,255,255,0.04)",
    border: "1px solid rgba(255,255,255,0.06)",
  };
  const tiles = stats
    ? [
        ["RESERVE BALANCE", formatTokens(stats.reserve), "#3F8487"],
        ["TOTAL COLLECTED", formatTokens(stats.totalCollected), "#F4ECDC"],
        ["GRANTED TO MAINTAINERS", formatTokens(stats.totalDisbursed), "#FF7A6B"],
        ["MAINTAINERS FUNDED", String(stats.maintainersFunded), "#7357FF"],
        [
          "GRANTS PAID / VOTED",
          `${stats.grantsDisbursed} / ${stats.grantsProposed}`,
          "#F4ECDC",
        ],
        ["PROTOCOL FEE SHARE", `${(stats.feeBps / 100).toFixed(2)}%`, "#a2a586"],
      ]
    : [];

  return (
    <section aria-labelledby="sustainability-heading">
      <div
        id="sustainability-heading"
        style={{
          fontSize: "10px",
          letterSpacing: "1.5px",
          color: "var(--hp-teal-muted)",
          fontWeight: 900,
          marginBottom: "12px",
        }}
      >
        OPEN SOURCE SUSTAINABILITY
      </div>
      {stats ? (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
            gap: "10px",
          }}
        >
          {tiles.map(([name, value, color]) => (
            <div key={name} style={tile}>
              <div style={label}>{name}</div>
              <div style={{ fontSize: "15px", color, fontWeight: 700 }}>
                {value}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <p
          style={{
            color: "rgba(242,236,220,0.4)",
            fontSize: "12px",
            lineHeight: 1.6,
            margin: 0,
          }}
        >
          Sustainability reserve not deployed. Set
          VITE_HELPHONE_DAO_CONTRACT_ID to show dependency funding stats.
        </p>
      )}
    </section>
  );
}

function CampaignCard({
  campaignId,
  balance,
  payoutAmount,
  isClaimed,
  onContribute,
  contributing,
}) {
  const [contributeAmount, setContributeAmount] = useState("");
  const balanceFormatted =
    balance != null ? (balance / 10_000_000).toFixed(2) : "—";
  const payoutFormatted =
    payoutAmount != null ? (payoutAmount / 10_000_000).toFixed(2) : "—";
  const remainingClaims =
    payoutAmount > 0 && balance != null
      ? Math.floor(balance / payoutAmount)
      : 0;

  return (
    <div
      style={{
        background: "var(--hp-forest)",
        borderRadius: "16px",
        border: "1px solid rgba(255,255,255,0.08)",
        padding: "20px",
        marginBottom: "12px",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          marginBottom: "14px",
          flexWrap: "wrap",
          gap: "8px",
        }}
      >
        <div>
          <div
            style={{
              fontSize: "10px",
              letterSpacing: "1.2px",
              color: "var(--hp-teal-muted)",
              fontWeight: 900,
              marginBottom: "4px",
            }}
          >
            CAMPAIGN
          </div>
          <div
            style={{
              fontSize: "12px",
              color: "var(--hp-cream-text)",
              fontFamily: "'Courier New', monospace",
              wordBreak: "break-all",
            }}
          >
            {campaignId.length > 20
              ? `${campaignId.slice(0, 10)}...${campaignId.slice(-8)}`
              : campaignId}
          </div>
        </div>
        <div
          style={{
            padding: "4px 10px",
            borderRadius: "999px",
            background: isClaimed
              ? "rgba(255,122,107,0.15)"
              : remainingClaims > 0
                ? "rgba(63,132,135,0.15)"
                : "rgba(162,165,134,0.15)",
            border: `1px solid ${
              isClaimed
                ? "rgba(255,122,107,0.3)"
                : remainingClaims > 0
                  ? "rgba(63,132,135,0.3)"
                  : "rgba(162,165,134,0.3)"
            }`,
            fontSize: "10px",
            fontWeight: 700,
            color: isClaimed
              ? "var(--hp-coral)"
              : remainingClaims > 0
                ? "var(--hp-teal)"
                : "var(--hp-sage)",
          }}
        >
          {isClaimed ? "CLAIMED" : remainingClaims > 0 ? "ACTIVE" : "EMPTY"}
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr 1fr",
          gap: "8px",
          marginBottom: "14px",
        }}
      >
        <div
          style={{
            padding: "10px",
            borderRadius: "8px",
            background: "rgba(255,255,255,0.04)",
            border: "1px solid rgba(255,255,255,0.06)",
          }}
        >
          <div
            style={{
              fontSize: "9px",
              letterSpacing: "1px",
              color: "rgba(242,236,220,0.72)",
              marginBottom: "4px",
            }}
          >
            BALANCE
          </div>
          <div style={{ fontSize: "13px", color: "var(--hp-cream-text)", fontWeight: 700 }}>
            {balanceFormatted} USDC
          </div>
        </div>
        <div
          style={{
            padding: "10px",
            borderRadius: "8px",
            background: "rgba(255,255,255,0.04)",
            border: "1px solid rgba(255,255,255,0.06)",
          }}
        >
          <div
            style={{
              fontSize: "9px",
              letterSpacing: "1px",
              color: "rgba(242,236,220,0.72)",
              marginBottom: "4px",
            }}
          >
            PER CLAIM
          </div>
          <div style={{ fontSize: "13px", color: "var(--hp-coral)", fontWeight: 700 }}>
            {payoutFormatted} USDC
          </div>
        </div>
        <div
          style={{
            padding: "10px",
            borderRadius: "8px",
            background: "rgba(255,255,255,0.04)",
            border: "1px solid rgba(255,255,255,0.06)",
          }}
        >
          <div
            style={{
              fontSize: "9px",
              letterSpacing: "1px",
              color: "rgba(242,236,220,0.72)",
              marginBottom: "4px",
            }}
          >
            CLAIMS LEFT
          </div>
          <div
            style={{
              fontSize: "13px",
              color: "var(--hp-purple)",
              fontWeight: 700,
            }}
          >
            {remainingClaims}
          </div>
        </div>
      </div>

      {/* Contribute funds */}
      <div style={{ display: "flex", gap: "8px" }}>
        <input
          type="number"
          value={contributeAmount}
          onChange={(e) => setContributeAmount(e.target.value)}
          placeholder="Amount (USDC)"
          min="0"
          step="1"
          style={{
            flex: 1,
            padding: "10px 12px",
            borderRadius: "8px",
            border: "1px solid rgba(255,255,255,0.1)",
            background: "rgba(255,255,255,0.05)",
            color: "var(--hp-cream-text)",
            fontSize: "13px",
            outline: "none",
          }}
        />
        <button
          type="button"
          onClick={() => {
            const amt = Number(contributeAmount);
            if (amt > 0) {
              onContribute(campaignId, amt);
              setContributeAmount("");
            }
          }}
          disabled={
            contributing || !contributeAmount || Number(contributeAmount) <= 0
          }
          style={{
            padding: "10px 16px",
            borderRadius: "8px",
            border: "none",
            background:
              contributing || !contributeAmount || Number(contributeAmount) <= 0
                ? "rgba(115,87,255,0.3)"
                : "var(--hp-purple)",
            color: "var(--hp-white)",
            fontSize: "12px",
            fontWeight: 700,
            cursor:
              contributing || !contributeAmount || Number(contributeAmount) <= 0
                ? "not-allowed"
                : "pointer",
          }}
        >
          {contributing ? "..." : "Fund"}
        </button>
      </div>
    </div>
  );
}

export default function VaultDashboard() {
  useDocumentTitle("Aegis Vault");

  const [walletAddress, setWalletAddress] = useState("");
  const [searchId, setSearchId] = useState("");
  const [campaigns, setCampaigns] = useState({});
  const [payoutAmount, setPayoutAmount] = useState(null);
  const [loading, setLoading] = useState(true);
  const [contributing, setContributing] = useState(false);
  const [message, setMessage] = useState("");
  const [messageType, setMessageType] = useState("info");
  const [sustainability, setSustainability] = useState(null);
  const [treasury, setTreasury] = useState([]);
  const [treasuryLoading, setTreasuryLoading] = useState(true);
  const [stateCostSummary, setStateCostSummary] = useState(null);
  const [zonePrivacy, setZonePrivacy] = useState(null);
  const [cascadeProposalId, setCascadeProposalId] = useState("");
  const [cascadeIncidentId, setCascadeIncidentId] = useState("");
  const [cascadeAsset, setCascadeAsset] = useState("");
  const [cascadeRecipient, setCascadeRecipient] = useState("");
  const [cascadeAmount, setCascadeAmount] = useState("");
  const [cascadeTxState, setCascadeTxState] = useState("idle");
  const [cascadeError, setCascadeError] = useState(null);
  const [opsSnapshot, setOpsSnapshot] = useState(null);

  // Real-time multi-asset treasury reserves (#541): refresh every 15s.
  useEffect(() => {
    let cancelled = false;
    async function refresh() {
      try {
        const rows = await getTreasurySnapshot();
        if (!cancelled) setTreasury(rows);
      } catch {
      } finally {
        if (!cancelled) setTreasuryLoading(false);
      }
    }
    refresh();
    const timer = setInterval(refresh, 15_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function refreshOps() {
      try {
        const res = await fetch("/health/ops", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled) setOpsSnapshot(data);
      } catch {
        // Ops metrics are advisory for the treasury panel.
      }
    }
    refreshOps();
    const timer = setInterval(refreshOps, 15_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function refreshCost() {
      try {
        const res = await fetch('/api/state/snapshots/latest');
        if (!res.ok) return;
        const data = await res.json();
        const summary = data?.snapshot?.metadata?.costSummary || null;
        if (!cancelled && summary) setStateCostSummary(summary);
      } catch {
        // static/local mode may not expose snapshot endpoint
      }
    }
    refreshCost();
    const timer = setInterval(refreshCost, 15_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function sync() {
      try {
        const result = await StellarWalletsKit.getAddress();
        if (cancelled) return;
        if (result?.address) setWalletAddress(sanitizeAddress(result.address));
      } catch {}
    }
    sync();
    const off = StellarWalletsKit.on(KitEventType.STATE_UPDATED, (e) => {
      if (!cancelled) setWalletAddress(sanitizeAddress(e?.payload?.address));
    });
    const offDisc = StellarWalletsKit.on(KitEventType.DISCONNECT, () => {
      if (!cancelled) setWalletAddress("");
    });
    return () => {
      cancelled = true;
      off();
      offDisc();
    };
  }, []);

  const loadPayout = useCallback(async () => {
    try {
      const payout = await getAegisPayoutAmount();
      setPayoutAmount(payout);
    } catch {}
  }, []);

  useEffect(() => {
    loadPayout();
    getZonePrivacyPolicy().then(setZonePrivacy).catch(() => setZonePrivacy(null));
    setLoading(false);
  }, [loadPayout]);

  // Real-time reserve stats: refresh every 15s while the page is open.
  useEffect(() => {
    let cancelled = false;
    async function loadSustainability() {
      try {
        const stats = await getSustainabilityStats();
        if (!cancelled) setSustainability(stats);
      } catch {}
    }
    loadSustainability();
    const timer = setInterval(loadSustainability, 15_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  async function handleConnectWallet() {
    try {
      const { address } = await StellarWalletsKit.authModal();
      const sanitized = sanitizeAddress(address);
      if (sanitized) setWalletAddress(sanitized);
    } catch {}
  }

  async function lookupCampaign() {
    const id = searchId.trim();
    if (!id) return;
    setLoading(true);
    setMessage("");
    try {
      const balance = await getAegisCampaignBalance(id);
      setCampaigns((prev) => ({
        ...prev,
        [id]: { balance, loaded: true },
      }));
    } catch (err) {
      setMessage("Campaign lookup failed: " + err.message);
      setMessageType("error");
    }
    setLoading(false);
  }

  async function handleContribute(campaignId, amountUSDC) {
    if (!walletAddress) {
      setMessage("Connect your wallet first.");
      setMessageType("error");
      return;
    }
    setContributing(true);
    setMessage("");
    try {
      // Build a minimal public_inputs_prefix for the campaign
      // Format: box_x_min(32) | box_x_max(32) | box_y_min(32) | box_y_max(32) | campaign_id(32) = 160 bytes
      const campaignIdBytes = new Uint8Array(32);
      const idNum = BigInt(
        campaignId.length <= 19 ? campaignId : campaignId.slice(0, 19),
      );
      const idHex = idNum.toString(16).padStart(64, "0");
      for (let i = 0; i < 32; i++) {
        campaignIdBytes[i] = parseInt(idHex.slice(i * 2, i * 2 + 2), 16);
      }

      // Preflight zone against differential-privacy policy (#529)
      const policy = await getZonePrivacyPolicy().catch(() => null);
      let zoneResult = null;
      if (policy && policy.enabled) {
        zoneResult = buildCampaignZone({
          lat: 48.8566,
          lng: 2.3522,
          radiusMeters: 3000,
          campaignId,
          privacy: policy,
        });

        if (!zoneResult.ok) {
          setMessage(`Zone rejected: ${zoneResult.reason}`);
          setMessageType("error");
          setContributing(false);
          return;
        }
      }

      // Format: box_x_min(32) | box_x_max(32) | box_y_min(32) | box_y_max(32) | campaign_id(32) = 160 bytes
      const prefix = new Uint8Array(160);
      if (zoneResult && zoneResult.ok) {
        const writeU64 = (offset, valStr) => {
          let v = BigInt(valStr);
          for (let i = 31; i >= 0; i--) {
            prefix[offset + i] = Number(v & 0xffn);
            v >>= 8n;
          }
        };
        writeU64(0, zoneResult.box.boxXMin);
        writeU64(32, zoneResult.box.boxXMax);
        writeU64(64, zoneResult.box.boxYMin);
        writeU64(96, zoneResult.box.boxYMax);
      }
      prefix.set(campaignIdBytes, 128);

      const stroops = BigInt(Math.round(amountUSDC * 10_000_000));
      await fundZone(prefix, stroops, StellarWalletsKit);

      setMessage(
        `Funded campaign ${campaignId.slice(0, 12)}... with ${amountUSDC} USDC`,
      );
      setMessageType("success");

      // Refresh balance
      const newBalance = await getAegisCampaignBalance(campaignId);
      setCampaigns((prev) => ({
        ...prev,
        [campaignId]: { balance: newBalance, loaded: true },
      }));
    } catch (err) {
      setMessage("Contribution failed: " + err.message);
      setMessageType("error");
    }
    setContributing(false);
  }

  const cardStyle = {
    background: "#1c2c24",
    borderRadius: "16px",
    border: "1px solid rgba(255,255,255,0.08)",
    padding: "24px",
    marginBottom: "16px",
  };

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "#0f1a16",
        padding: "20px",
        fontFamily: "Inter, Helvetica Neue, sans-serif",
      }}
    >
      <div style={{ maxWidth: "680px", margin: "0 auto", paddingTop: "20px" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: "24px",
            flexWrap: "wrap",
            gap: "12px",
          }}
        >
          <div>
            <Link
              to="/help"
              style={{
                color: "var(--hp-teal-muted)",
                textDecoration: "none",
                fontSize: "12px",
                fontWeight: 600,
              }}
            >
              ← HelPhone
            </Link>
            <h1
              style={{
                color: "var(--hp-cream-text)",
                fontFamily: "'Instrument Serif',serif",
                fontSize: "28px",
                fontWeight: 400,
                margin: "6px 0 0",
              }}
            >
              Aegis Vault
            </h1>
            <p
              style={{
                color: "rgba(242,236,220,0.4)",
                fontSize: "13px",
                margin: "4px 0 0",
              }}
            >
              Fund emergency aid campaigns and track claim progress
            </p>
          </div>
          <div>
            {walletAddress ? (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                }}
              >
                <div
                  style={{
                    width: "8px",
                    height: "8px",
                    borderRadius: "50%",
                    background: "var(--hp-teal)",
                  }}
                />
                <span
                  style={{
                    fontSize: "11px",
                    color: "var(--hp-teal)",
                    fontFamily: "'Courier New', monospace",
                  }}
                >
                  {walletAddress.slice(0, 8)}...
                </span>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleConnectWallet}
                style={{
                  padding: "10px 18px",
                  borderRadius: "10px",
                  border: "1px solid rgba(115,87,255,0.3)",
                  background: "rgba(115,87,255,0.1)",
                  color: "var(--hp-purple-soft)",
                  fontSize: "13px",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                Connect Wallet
              </button>
            )}
          </div>
        </div>

        {message && (
          <div
            style={{
              padding: "12px 16px",
              borderRadius: "10px",
              marginBottom: "16px",
              fontSize: "13px",
              fontWeight: 600,
              background:
                messageType === "success"
                  ? "rgba(63,132,135,0.15)"
                  : "rgba(255,122,107,0.15)",
              color: messageType === "success" ? "var(--hp-teal)" : "var(--hp-coral)",
              border: `1px solid ${
                messageType === "success"
                  ? "rgba(63,132,135,0.3)"
                  : "rgba(255,122,107,0.3)"
              }`,
            }}
          >
            {message}
          </div>
        )}

        {/* Payout Info */}
        <div style={cardStyle}>
          <div
            style={{
              fontSize: "10px",
              letterSpacing: "1.5px",
              color: "var(--hp-teal-muted)",
              fontWeight: 900,
              marginBottom: "12px",
            }}
          >
            VAULT STATUS
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: "10px",
            }}
          >
            <div
              style={{
                padding: "12px",
                borderRadius: "10px",
                background: "rgba(255,255,255,0.04)",
                border: "1px solid rgba(255,255,255,0.06)",
              }}
            >
              <div
                style={{
                  fontSize: "9px",
                  letterSpacing: "1px",
                  color: "rgba(242,236,220,0.72)",
                  marginBottom: "4px",
                }}
              >
                PAYOUT PER CLAIM
              </div>
              <div
                style={{
                  fontSize: "15px",
                  color: "var(--hp-coral)",
                  fontWeight: 700,
                }}
              >
                {payoutAmount != null
                  ? `${(payoutAmount / 10_000_000).toFixed(2)} USDC`
                  : "—"}
              </div>
            </div>
            <div
              style={{
                padding: "12px",
                borderRadius: "10px",
                background: "rgba(255,255,255,0.04)",
                border: "1px solid rgba(255,255,255,0.06)",
              }}
            >
              <div
                style={{
                  fontSize: "9px",
                  letterSpacing: "1px",
                  color: "rgba(242,236,220,0.72)",
                  marginBottom: "4px",
                }}
              >
                CAMPAIGNS TRACKED
              </div>
              <div
                style={{
                  fontSize: "15px",
                  color: "var(--hp-purple)",
                  fontWeight: 700,
                }}
              >
                {Object.keys(campaigns).length}
              </div>
            </div>
          </div>
        </div>

        {/* Open source sustainability reserve (#587) */}
        <div style={cardStyle}>
          <SustainabilityPanel stats={sustainability} />
        </div>

        {/* Campaign Lookup */}
        <div style={cardStyle}>
          <div
            style={{
              fontSize: "10px",
              letterSpacing: "1.5px",
              color: "var(--hp-teal-muted)",
              fontWeight: 900,
              marginBottom: "12px",
            }}
          >
            LOOKUP CAMPAIGN
          </div>
          <p
            style={{
              color: "rgba(242,236,220,0.4)",
              fontSize: "12px",
              lineHeight: 1.6,
              marginBottom: "12px",
            }}
          >
            Enter a campaign ID to check its balance and claim status.
          </p>
          <div style={{ display: "flex", gap: "8px" }}>
            <input
              type="text"
              value={searchId}
              onChange={(e) => setSearchId(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") lookupCampaign();
              }}
              placeholder="Campaign ID"
              style={{
                flex: 1,
                padding: "10px 12px",
                borderRadius: "8px",
                border: "1px solid rgba(255,255,255,0.1)",
                background: "rgba(255,255,255,0.05)",
                color: "var(--hp-cream-text)",
                fontSize: "13px",
                fontFamily: "'Courier New', monospace",
                outline: "none",
              }}
            />
            <button
              type="button"
              onClick={lookupCampaign}
              disabled={loading || !searchId.trim()}
              style={{
                padding: "10px 18px",
                borderRadius: "8px",
                border: "none",
                background:
                  loading || !searchId.trim()
                    ? "rgba(115,87,255,0.3)"
                    : "var(--hp-purple)",
                color: "var(--hp-white)",
                fontSize: "13px",
                fontWeight: 700,
                cursor: loading || !searchId.trim() ? "not-allowed" : "pointer",
              }}
            >
              {loading ? "..." : "Look Up"}
            </button>
          </div>
        </div>

        {/* Campaign List */}
        {Object.keys(campaigns).length > 0 && (
          <div>
            <div
              style={{
                fontSize: "10px",
                letterSpacing: "1.5px",
                color: "var(--hp-teal-muted)",
                fontWeight: 900,
                marginBottom: "12px",
              }}
            >
              CAMPAIGNS ({Object.keys(campaigns).length})
            </div>
            {Object.entries(campaigns).map(([id, data]) => (
              <CampaignCard
                key={id}
                campaignId={id}
                balance={data.balance}
                payoutAmount={payoutAmount}
                isClaimed={false}
                onContribute={handleContribute}
                contributing={contributing}
              />
            ))}
          </div>
        )}

        {Object.keys(campaigns).length === 0 && !loading && (
          <div
            style={{
              ...cardStyle,
              textAlign: "center",
              padding: "40px 24px",
            }}
          >
            <div
              style={{
                fontSize: "40px",
                marginBottom: "12px",
                opacity: 0.3,
              }}
            >
              🛡️
            </div>
            <p
              style={{
                color: "rgba(242,236,220,0.4)",
                fontSize: "13px",
                lineHeight: 1.6,
              }}
            >
              No campaigns loaded yet. Use the lookup above to find a campaign
              by its ID, or check the Help page to fund a zone.
            </p>
          </div>
        )}
        <form
          aria-label="Execute grant cascade"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!walletAddress) {
              setCascadeError({ message: "Connect your wallet first." });
              setCascadeTxState("failed");
              return;
            }
            setCascadeTxState("pending");
            setCascadeError(null);
            try {
              const result = await executeGrantCascade(cascadeProposalId, {
                wallet: StellarWalletsKit,
                signer: walletAddress,
                incidentId: Number(cascadeIncidentId),
                asset: cascadeAsset.trim(),
                recipient: cascadeRecipient.trim(),
                amount: cascadeAmount.trim(),
              });
              setCascadeTxState(result.confirmed ? "success" : "submitted");
            } catch (err) {
              setCascadeTxState("failed");
              setCascadeError(err);
            }
          }}
          style={{ ...cardStyle, marginBottom: "12px" }}
        >
          <h2 style={{ margin: "0 0 12px", fontSize: "16px" }}>Grant cascade</h2>
          <input aria-label="Proposal id" placeholder="Proposal id" value={cascadeProposalId} onChange={(e) => setCascadeProposalId(e.target.value)} style={{ width: "100%", marginBottom: "8px" }} />
          <input aria-label="Incident id" placeholder="Incident id" value={cascadeIncidentId} onChange={(e) => setCascadeIncidentId(e.target.value)} style={{ width: "100%", marginBottom: "8px" }} />
          <input aria-label="Asset contract" placeholder="Asset contract (C…)" value={cascadeAsset} onChange={(e) => setCascadeAsset(e.target.value)} style={{ width: "100%", marginBottom: "8px" }} />
          <input aria-label="Recipient" placeholder="Recipient (G…)" value={cascadeRecipient} onChange={(e) => setCascadeRecipient(e.target.value)} style={{ width: "100%", marginBottom: "8px" }} />
          <input aria-label="Amount" placeholder="Amount (stroops)" value={cascadeAmount} onChange={(e) => setCascadeAmount(e.target.value)} style={{ width: "100%", marginBottom: "8px" }} />
          <button type="submit" disabled={cascadeTxState === "pending"}>
            {cascadeTxState === "pending" ? "Executing…" : "Execute cascade"}
          </button>
        </form>
        <TreasuryPanel
          rows={treasury}
          loading={treasuryLoading}
          stateCostSummary={stateCostSummary}
          cascade={cascadeProposalId ? {
            proposalId: cascadeProposalId,
            txState: cascadeTxState,
            error: cascadeError,
          } : null}
          ops={opsSnapshot}
        />
        <OracleQuoteForm getQuote={getOracleQuote} />
      </div>
    </div>
  );
}
