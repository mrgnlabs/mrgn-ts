import { describe, expect, test } from "@jest/globals";
import {
  PACKET_DATA_SIZE,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { getTxSize, splitInstructionsToFitTransactions } from "../../modules/transactions";

const payerKey = new PublicKey(new Uint8Array(32).fill(1));
const blockhash = PublicKey.default.toBase58();

function instruction(bytes: number) {
  return new TransactionInstruction({ keys: [], programId: SystemProgram.programId, data: Buffer.alloc(bytes) });
}

function versioned(ix: TransactionInstruction) {
  const message = new TransactionMessage({ payerKey, recentBlockhash: blockhash, instructions: [ix] });
  return new VersionedTransaction(message.compileToV0Message());
}

describe("transaction wire size", () => {
  test("counts the signature section once on repeated legacy measurements", () => {
    const tx = new Transaction({ feePayer: payerKey, recentBlockhash: blockhash }).add(instruction(16));
    const first = getTxSize(tx);
    const second = getTxSize(tx);
    const size = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
    expect([first, second]).toEqual([size, size]);
  });

  test("does not add another key when the first signer is the implicit fee payer", () => {
    const tx = new Transaction({ recentBlockhash: blockhash }).add(instruction(16));
    tx.setSigners(payerKey);
    const size = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
    expect(getTxSize(tx)).toBe(size);
  });

  // Keep the instruction data length in the two-byte shortvec range.
  const overhead = versioned(instruction(200)).serialize().length - 200;
  const capacity = PACKET_DATA_SIZE - overhead;
  const opts = { blockhash, payerKey, luts: [] };

  test("keeps a v0 transaction that fills the packet exactly", () => {
    const ix = instruction(capacity);
    expect(versioned(ix).serialize().length).toBe(PACKET_DATA_SIZE);
    expect(getTxSize(versioned(ix))).toBe(PACKET_DATA_SIZE);
    expect(splitInstructionsToFitTransactions([], [ix], opts)).toHaveLength(1);
  });

  test("rejects a single instruction one byte over the packet limit", () => {
    const ix = instruction(capacity + 1);
    expect(versioned(ix).serialize().length).toBe(PACKET_DATA_SIZE + 1);
    expect(() => splitInstructionsToFitTransactions([], [ix], opts)).toThrow("Single instruction too large");
  });
});
