/**
 * ship-swap.ts - earn the "First swap in a pool" Ship Weeks badge.
 *
 * Swaps a small amount of uqor for FestETH in AMM pool 1 on the Diana
 * testnet, from the main deployer account (Quantum Flip's listed project
 * address, which the Ship Weeks checker reads). Run once; the badge is
 * then claimed by pressing Check on the Ship Weeks page.
 *
 * Usage (from the quantum-flip repo directory):
 *   npx tsx scripts/ship-swap.ts
 *
 * Secrets are read into memory only to sign; nothing here prints a
 * mnemonic or a private key.
 */
import { StargateClient } from "@cosmjs/stargate";
import type { EncodeObject } from "@cosmjs/proto-signing";
import {
  EthNativeSigner,
  deriveUnifiedAccount,
  msg,
  type UnifiedAccount,
} from "@qorechain/sdk";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** QoreChain testnet (qorechain-diana). Nothing else is allowed. */
const CHAIN_ID = "qorechain-diana";
const REST = "https://api-testnet.qore.host";
const RPC = "https://rpc-testnet.qore.host";

/** Main deployer (Quantum Flip) — the swap must come from a project address. */
const EXPECTED_EVM = "0x32fA73e4Eb17d13873D074cdc44105625D48eCD6";

/** Pool 1: FestETH <-> uqor, constant_product, active. */
const POOL_ID = "1";
const FESTETH_DENOM = "erc20:0x02292293c13880a26242690eb70a0e42B8E91c28";
const SWAP_IN_UQOR = "10000"; // 0.01 QOR
const MIN_OUT = "1000"; // expected ~9,400 out; very safe floor

const FEE = { amount: [{ denom: "uqor", amount: "100000" }], gas: "800000" };

function repoFile(name: string): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", name);
}

function readEnvFile(name: string): Record<string, string> {
  const file = repoFile(name);
  if (!fs.existsSync(file)) throw new Error(`Missing ${name}.`);
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[trimmed.slice(0, eq).trim()] = value;
  }
  return out;
}

async function accountSequence(address: string): Promise<{ accountNumber: bigint; sequence: bigint }> {
  const res = await fetch(`${REST}/cosmos/auth/v1beta1/accounts/${address}`);
  if (!res.ok) throw new Error(`account query failed: HTTP ${res.status}`);
  const body = (await res.json()) as { account?: Record<string, unknown> };
  const acc = (body.account?.base_account ?? body.account ?? {}) as Record<string, string>;
  return { accountNumber: BigInt(acc.account_number ?? "0"), sequence: BigInt(acc.sequence ?? "0") };
}

async function waitForTx(hash: string, timeoutMs = 60_000): Promise<{ code: number; height: string; rawLog: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${REST}/cosmos/tx/v1beta1/txs/${hash}`);
    if (res.ok) {
      const body = (await res.json()) as { tx_response?: Record<string, unknown> };
      const r = body.tx_response;
      if (r) {
        return {
          code: Number(r.code ?? 0),
          height: String(r.height ?? "0"),
          rawLog: String(r.raw_log ?? ""),
        };
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Transaction ${hash} was not seen in a block in time.`);
}

async function main(): Promise<void> {
  const env = readEnvFile(".env");
  if (env.QORE_NETWORK && env.QORE_NETWORK !== "testnet") {
    throw new Error(`Refusing to run: .env says QORE_NETWORK=${env.QORE_NETWORK}; testnet only.`);
  }
  const mnemonic = env.QORE_MNEMONIC?.trim();
  if (!mnemonic) throw new Error("Set QORE_MNEMONIC in .env.");
  const acc: UnifiedAccount = await deriveUnifiedAccount(mnemonic, 0);
  if (acc.evm.toLowerCase() !== EXPECTED_EVM.toLowerCase()) {
    throw new Error(`The .env mnemonic derives ${acc.evm}, not the expected ${EXPECTED_EVM}. Refusing to continue.`);
  }

  const swap = msg.amm.swapExactIn({
    sender: acc.cosmos,
    poolId: POOL_ID,
    tokenIn: { denom: "uqor", amount: SWAP_IN_UQOR },
    denomOut: FESTETH_DENOM,
    minOut: MIN_OUT,
  });
  const messages: EncodeObject[] = [swap];

  const { accountNumber, sequence } = await accountSequence(acc.cosmos);
  const signer = new EthNativeSigner(acc, { signMode: "hybrid", rest: REST });
  const transport = await StargateClient.connect(RPC);
  let res: { transactionHash: string; code: number };
  try {
    res = await signer.signAndBroadcast(transport, {
      chainId: CHAIN_ID,
      accountNumber,
      sequence,
      fee: FEE,
      messages,
    });
  } finally {
    transport.disconnect();
  }
  const tx = await waitForTx(res.transactionHash);
  if (tx.code !== 0) {
    throw new Error(`Swap tx ${res.transactionHash} delivered with code ${tx.code}: ${tx.rawLog.slice(0, 500)}`);
  }
  console.log(`Swap OK: ${SWAP_IN_UQOR} uqor -> FestETH (pool ${POOL_ID})`);
  console.log(`hash: ${res.transactionHash}`);
  console.log(`height: ${tx.height}`);
  console.log(`log: ${tx.rawLog.slice(0, 400)}`);
}

main().catch((err) => {
  console.error(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
