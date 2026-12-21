import { describe, expect, test } from "@jest/globals";
import { compileTransaction, decompileTransactionMessage, getCompiledTransactionMessageDecoder } from "@solana/kit";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { toV1TransactionMessage } from "../kit";
import { TransactionType } from "../modules/transactions";

const key = (n: number) => new PublicKey(new Uint8Array(32).fill(n));
const payer = key(1);
const recipient = key(2);
const recentBlockhash = key(3).toBase58();
const transfer = SystemProgram.transfer({ fromPubkey: payer, toPubkey: recipient, lamports: 10 });
const limit = ComputeBudgetProgram.setComputeUnitLimit({ units: 210001 });
const bid = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100n });
const options = { lastValidBlockHeight: 55n, loadedAccountsDataSizeLimit: 4000000 };
const legacy = (...ixs: TransactionInstruction[]) =>
  Object.assign(new Transaction({ feePayer: payer, recentBlockhash }).add(...ixs), { type: TransactionType.DEPOSIT });

describe("toV1TransactionMessage", () => {
  test("keeps the original instructions intact and rounds the priority fee up once", () => {
    const tx = legacy(bid, limit, transfer, ComputeBudgetProgram.requestHeapFrame({ bytes: 65536 }));
    const { message, type } = toV1TransactionMessage(tx, options);
    const decoded = decompileTransactionMessage(
      getCompiledTransactionMessageDecoder().decode(compileTransaction(message).messageBytes)
    );
    if (decoded.version !== 1) throw new Error("Expected V1");
    expect(decoded.config).toEqual({
      computeUnitLimit: 210001,
      heapSize: 65536,
      loadedAccountsDataSizeLimit: 4000000,
      priorityFeeLamports: 22n,
    });
    expect(decoded.instructions).toHaveLength(1);
    expect(decoded.instructions[0].data).toEqual(Uint8Array.from(transfer.data));
    expect(tx.instructions).toHaveLength(4);
    expect(type).toBe(TransactionType.DEPOSIT);
  });

  test("resolves V0 lookup accounts and rejects missing tables", () => {
    const table = new AddressLookupTableAccount({
      key: key(4),
      state: {
        addresses: [recipient],
        deactivationSlot: 0xffffffffffffffffn,
        lastExtendedSlot: 1,
        lastExtendedSlotStartIndex: 0,
      },
    });
    const v0 = new TransactionMessage({
      payerKey: payer,
      recentBlockhash,
      instructions: [limit, transfer],
    }).compileToV0Message([table]);
    const tx = Object.assign(new VersionedTransaction(v0), {
      type: TransactionType.WITHDRAW,
      addressLookupTables: [table],
    });
    expect(v0.addressTableLookups).toHaveLength(1);
    const { message } = toV1TransactionMessage(tx, options);
    expect(message.instructions[0].accounts?.[1].address).toBe(recipient.toBase58());
    expect(message.config?.priorityFeeLamports).toBeUndefined();
    tx.addressLookupTables = [];
    expect(() => toV1TransactionMessage(tx, options)).toThrow(/lookup/i);
  });

  test("does not shift the end index of a flash loan", () => {
    const start = new TransactionInstruction({
      programId: key(6),
      keys: [{ pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false }],
      data: Buffer.from([14, 131, 33, 220, 81, 186, 180, 107, 2, 0, 0, 0, 0, 0, 0, 0]),
    });
    expect(() => toV1TransactionMessage(legacy(start, limit, transfer), options)).toThrow(/index-sensitive/);
  });

  test("rejects signatures, nonce advances, duplicate settings and missing limits", () => {
    const tx = legacy(limit, transfer);
    tx.signatures = [{ publicKey: payer, signature: Buffer.alloc(64, 1) }];
    expect(() => toV1TransactionMessage(tx, options)).toThrow(/unsigned/);
    const nonce = SystemProgram.nonceAdvance({ noncePubkey: key(5), authorizedPubkey: payer });
    expect(() => toV1TransactionMessage(legacy(nonce, transfer), options)).toThrow(/nonce/);
    expect(() => toV1TransactionMessage(legacy(limit, limit, transfer), options)).toThrow(/Duplicate/);
    expect(() => toV1TransactionMessage(legacy(transfer), options)).toThrow(/compute unit limit/);
    expect(() =>
      toV1TransactionMessage(legacy(limit, transfer), { ...options, loadedAccountsDataSizeLimit: 0 })
    ).toThrow(/loaded/);
  });
});
