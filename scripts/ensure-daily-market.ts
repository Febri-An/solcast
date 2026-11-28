/**
 * Daily market job (run by .github/workflows/daily-market.yml, or manually).
 *
 * Every run, in order:
 *   1. Resolve admin-created markets whose resolution window is open
 *      (sleeps until resolution_time+35s if the deadline is < 60 min away).
 *   2. Withdraw the admin's seed liquidity from resolved markets (recycles
 *      devnet SOL — this is what makes a daily market cheap).
 *   3. Create the next market, pinned to the next fixed UTC slot
 *      (default 03:00 UTC, at least MIN_HOURS_AHEAD away). `market_id` is the
 *      slot date (YYYYMMDD), so reruns can never create/seed twice.
 *   4. Write-through every touched market into Supabase `markets_cache`.
 *
 * Env:
 *   ADMIN_KEYPAIR_JSON | ADMIN_KEYPAIR_PATH   admin keypair (JSON array of 64 numbers)
 *   SOLANA_RPC_URL | NEXT_PUBLIC_SOLANA_RPC_URL
 *   PYTH_API_KEY                              required: Hermes now rejects keyless requests (401)
 *   NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 *   SLOT_HOUR_UTC (3)  MIN_HOURS_AHEAD (12)  SEED_SOL (0.1)  FEE_BPS (200)
 *   Flags: --dry-run
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { createNoopSigner, type Address } from "@solana/kit";
import { HermesClient } from "@pythnetwork/hermes-client";
import { createClient } from "@supabase/supabase-js";

import {
  getCreateMarketInstructionAsync,
  getWithdrawLiquidityInstruction,
  PREDICTION_MARKET_PROGRAM_ADDRESS,
} from "../app/generated/prediction_market";
import { deriveMarketAddress } from "../app/lib/program-pda";
import { resolveMarketWithPyth } from "../app/lib/pyth";
import { fetchMarketFromRpc, upsertMarketRow } from "../app/lib/markets-cache";
import {
  TARGET_PRICE_ENCODING_NANODOLLARS,
  formatMarketTargetUsd,
} from "../app/lib/market-format";
import { fetchAllMarkets } from "../keeper/src/markets";
import { keypairWallet } from "../keeper/src/wallet";

dotenv.config({ path: path.resolve(__dirname, "..", ".env") });

const DRY = process.argv.includes("--dry-run");
const SLOT_HOUR_UTC = Number(process.env.SLOT_HOUR_UTC ?? 3);
const MIN_HOURS_AHEAD = Number(process.env.MIN_HOURS_AHEAD ?? 12);
const SEED_LAMPORTS = BigInt(Math.round(Number(process.env.SEED_SOL ?? 0.1) * 1e9));
const FEE_BPS = Number(process.env.FEE_BPS ?? 200);
const GRACE_SEC = 30 * 60;
const HERMES_WAIT_SEC = 35;
const MAX_SLEEP_SEC = 60 * 60;

const FEEDS = [
  { symbol: "BTC", id: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43" },
  { symbol: "SOL", id: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d" },
  { symbol: "ETH", id: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace" },
];

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowSec = () => Math.floor(Date.now() / 1000);

function loadAdmin(): Keypair {
  const json = process.env.ADMIN_KEYPAIR_JSON;
  let raw: string;
  if (json) {
    raw = json;
  } else {
    const p = (process.env.ADMIN_KEYPAIR_PATH ?? "~/.config/solana/admin.json").replace(
      /^~/,
      os.homedir(),
    );
    raw = fs.readFileSync(p, "utf8");
  }
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw) as number[]));
}

/** Next fixed UTC slot that is at least MIN_HOURS_AHEAD from now. */
function nextSlot(now: number): number {
  const d = new Date(now * 1000);
  let slot = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), SLOT_HOUR_UTC) / 1000;
  while (slot < now + MIN_HOURS_AHEAD * 3600) slot += 86400;
  return slot;
}

function slotDateId(slot: number): bigint {
  const d = new Date(slot * 1000);
  return BigInt(d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate());
}

/** Round price to 3 significant digits, return nanodollars. */
async function targetNanos(feedId: string): Promise<bigint> {
  const hermes = new HermesClient(
    "https://hermes.pyth.network/",
    process.env.PYTH_API_KEY ? { accessToken: process.env.PYTH_API_KEY } : undefined,
  );
  const res = await hermes.getLatestPriceUpdates([feedId], { parsed: true });
  const p = res.parsed?.[0]?.price;
  if (!p) throw new Error("No parsed price from Hermes");
  const usd = Number(p.price) * 10 ** p.expo;
  if (!(usd > 0)) throw new Error(`Bad price ${usd}`);
  const step = 10 ** (Math.floor(Math.log10(usd)) - 2);
  const rounded = Math.round(usd / step) * step;
  return BigInt(Math.round(rounded * 100)) * 10_000_000n; // cents -> nanodollars
}

type KitIx = {
  programAddress: Address;
  accounts?: readonly { address: Address; role: number }[];
  data?: Readonly<Uint8Array>;
};

function toWeb3Ix(ix: KitIx): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programAddress),
    keys: (ix.accounts ?? []).map((a) => ({
      pubkey: new PublicKey(a.address),
      isSigner: a.role === 2 || a.role === 3,
      isWritable: a.role === 1 || a.role === 3,
    })),
    data: Buffer.from(ix.data ?? []),
  });
}

async function send(conn: Connection, admin: Keypair, ix: KitIx): Promise<string> {
  const tx = new Transaction().add(toWeb3Ix(ix));
  tx.feePayer = admin.publicKey;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.sign(admin);
  const sig = await conn.sendRawTransaction(tx.serialize());
  const r = await conn.confirmTransaction(
    { signature: sig, blockhash, lastValidBlockHeight },
    "confirmed",
  );
  if (r.value.err) throw new Error(`tx ${sig} failed: ${JSON.stringify(r.value.err)}`);
  return sig;
}

async function main() {
  const rpcUrl =
    process.env.SOLANA_RPC_URL ??
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL ??
    "https://api.devnet.solana.com";
  const admin = loadAdmin();
  const conn = new Connection(rpcUrl, "confirmed");
  const sbUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const sbKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const supabase =
    sbUrl && sbKey
      ? createClient(sbUrl, sbKey, { auth: { persistSession: false, autoRefreshToken: false } })
      : null;
  const touched = new Set<string>();

  log(`admin=${admin.publicKey.toBase58()} dry=${DRY} balance=${(await conn.getBalance(admin.publicKey)) / 1e9} SOL`);

  const programId = new PublicKey(PREDICTION_MARKET_PROGRAM_ADDRESS);
  // Only markets created by this job (market_id = YYYYMMDD slot date). Older,
  // manually created markets are intentionally left alone.
  const isDailyId = (id: bigint) => id >= 20_200_101n && id <= 99_991_231n;
  const mine = async () =>
    (await fetchAllMarkets(conn, programId)).filter(
      (m) =>
        new PublicKey(m.data.creator).equals(admin.publicKey) && isDailyId(m.data.marketId),
    );

  // 1. Resolve markets inside / about to enter the resolve window.
  for (const rec of await mine()) {
    const m = rec.data;
    if (m.resolved) continue;
    const res = Number(m.resolutionTime);
    const addr = rec.address.toBase58();
    const now = nowSec();
    if (now > res + GRACE_SEC) {
      log(`[resolve] ${addr} grace period closed — cannot resolve anymore`);
      continue;
    }
    const wait = res + HERMES_WAIT_SEC - now;
    if (wait > MAX_SLEEP_SEC) continue; // far in the future
    if (DRY) {
      log(`[resolve] (dry) would wait ${Math.max(wait, 0)}s then resolve ${addr}`);
      continue;
    }
    if (wait > 0) {
      log(`[resolve] ${addr} sleeping ${wait}s until deadline`);
      await sleep(wait * 1000);
    }
    let lastErr: unknown;
    for (let i = 0; i < 3; i++) {
      try {
        const sigs = await resolveMarketWithPyth(
          conn,
          keypairWallet(admin),
          addr,
          m.feedId,
          res,
        );
        log(`[resolve] ${addr} ok`, sigs.at(-1));
        lastErr = undefined;
        break;
      } catch (e) {
        lastErr = e;
        log(`[resolve] attempt ${i + 1} failed: ${(e as Error).message}`);
        await sleep(10_000);
      }
    }
    if (lastErr) log(`[resolve] ${addr} GAVE UP`);
    touched.add(addr);
  }

  // 2. Withdraw seed liquidity from resolved markets.
  for (const rec of await mine()) {
    const m = rec.data;
    const addr = rec.address.toBase58();
    if (!m.resolved || m.liquidityWithdrawn) continue;
    if (DRY) {
      log(`[withdraw] (dry) would withdraw from ${addr}`);
      continue;
    }
    try {
      const ix = getWithdrawLiquidityInstruction({
        admin: createNoopSigner(admin.publicKey.toBase58() as Address),
        market: addr as Address,
      });
      const sig = await send(conn, admin, ix as unknown as KitIx);
      log(`[withdraw] ${addr} ok`, sig);
      touched.add(addr);
    } catch (e) {
      log(`[withdraw] ${addr} skipped: ${(e as Error).message}`);
    }
  }

  // 3. Create the next market (idempotent via slot-date market_id).
  const slot = nextSlot(nowSec());
  const marketId = slotDateId(slot);
  const marketAddr = await deriveMarketAddress(admin.publicKey.toBase58() as Address, marketId);
  const feed = FEEDS[Number(marketId % BigInt(FEEDS.length))];
  if (await conn.getAccountInfo(new PublicKey(marketAddr))) {
    log(`[create] market ${marketId} (${marketAddr}) already exists — skipping`);
    touched.add(marketAddr);
  } else {
    const target = await targetNanos(feed.id);
    const question = `Will ${feed.symbol} be above $${formatMarketTargetUsd(target, TARGET_PRICE_ENCODING_NANODOLLARS)}?`;
    log(`[create] ${question} resolves ${new Date(slot * 1000).toISOString()} id=${marketId}`);
    if (!DRY) {
      const ix = await getCreateMarketInstructionAsync({
        creator: createNoopSigner(admin.publicKey.toBase58() as Address),
        marketId,
        question,
        resolutionTime: BigInt(slot),
        feedId: Uint8Array.from(Buffer.from(feed.id, "hex")),
        targetPrice: target,
        targetPriceEncoding: TARGET_PRICE_ENCODING_NANODOLLARS,
        initialLiquidity: SEED_LAMPORTS,
        feeBps: FEE_BPS,
      });
      const sig = await send(conn, admin, ix as unknown as KitIx);
      log(`[create] ok ${marketAddr}`, sig);
      touched.add(marketAddr);
    }
  }

  // 4. Cache write-through.
  if (supabase && !DRY) {
    for (const addr of touched) {
      try {
        const row = await fetchMarketFromRpc(rpcUrl, addr);
        if (row) await upsertMarketRow(supabase, row);
        log(`[cache] upserted ${addr}`);
      } catch (e) {
        log(`[cache] ${addr} failed: ${(e as Error).message}`);
      }
    }
  } else if (!supabase) {
    log("[cache] Supabase env missing — cache not updated");
  }
  log("done");
}

main().catch((e) => {
  console.error("[fatal]", e);
  process.exit(1);
});
