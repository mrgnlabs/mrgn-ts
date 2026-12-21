import { describe, expect, test } from "@jest/globals";
import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Keypair,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { TransactionType } from "@mrgnlabs/mrgn-common";

import { formatTransactions, getCappedPriorityFee } from "../services/transaction/helpers/tx-formatting";

const feePayer = Keypair.generate().publicKey;
const blockhash = Keypair.generate().publicKey.toBase58();
const transfer = SystemProgram.transfer({ fromPubkey: feePayer, toPubkey: Keypair.generate().publicKey, lamports: 1 });

describe.each(["legacy", "v0"])("RPC priority fees from %s transactions", (version) => {
  function price(priorityFeeMicro: number, maxCapUi?: number) {
    const tx =
      version === "legacy"
        ? new Transaction().add(transfer)
        : new VersionedTransaction(
            new TransactionMessage({
              payerKey: feePayer,
              recentBlockhash: blockhash,
              instructions: [transfer],
            }).compileToV0Message()
          );
    // The formatter adds 50k headroom, giving a 200k CU limit.
    const input = Object.assign(tx, { type: TransactionType.DEPOSIT, unitsConsumed: 150_000 });
    const [formatted] = formatTransactions([input], "RPC", blockhash, {
      feePayer,
      priorityFeeMicro,
      maxCapUi,
      bundleTipUi: 0,
    });
    const { instructions } = TransactionMessage.decompile(formatted.message);
    const prices = instructions.filter(
      (ix) =>
        ix.programId.equals(ComputeBudgetProgram.programId) &&
        ComputeBudgetInstruction.decodeInstructionType(ix) === "SetComputeUnitPrice"
    );
    expect(prices).toHaveLength(1);
    return ComputeBudgetInstruction.decodeSetComputeUnitPrice(prices[0]).microLamports;
  }

  test("keeps per-CU bids when no cap binds", () => {
    expect(price(1)).toBe(1n);
    expect(price(1001, 0)).toBe(1001n);
    expect(price(1001, 0.001)).toBe(1001n);
  });

  test("rounds a fractional lamport cap down before calculating the maximum bid", () => {
    expect(price(1001, 0.0000000015)).toBe(5n);
    expect(price(1001, 0.0000000009)).toBe(0n);
  });

  test("retains the hard limit of 0.1 SOL", () => {
    expect(price(1_000_000_000, 1)).toBe(500_000_000n);
  });
});

test("reports the rounded fee of the encoded bid in SOL", () => {
  expect(getCappedPriorityFee(1, 200_000).feeUi).toBe(0.000000001);
  expect(getCappedPriorityFee(1001, 200_000).feeUi).toBe(0.000000201);
  expect(getCappedPriorityFee(1001, 200_000, 0.0000000015).feeUi).toBe(0.000000001);
});
