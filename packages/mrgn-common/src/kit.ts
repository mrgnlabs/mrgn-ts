import { fromLegacyTransactionInstruction } from "@solana/compat";
import {
  address,
  appendTransactionMessageInstructions,
  assertIsTransactionMessageWithinSizeLimit,
  blockhash,
  createTransactionMessage,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type V1TransactionConfig,
} from "@solana/kit";
import {
  ComputeBudgetProgram,
  Ed25519Program,
  Secp256k1Program,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemInstruction,
  SystemProgram,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  decodeComputeBudgetInstruction,
  decompileV0Transaction,
  isV0Tx,
  type SolanaTransaction,
} from "./modules/transactions";

type TransactionConfig = Required<Pick<V1TransactionConfig, "computeUnitLimit" | "loadedAccountsDataSizeLimit">> &
  V1TransactionConfig;

export type V1ConversionOptions = {
  /** Must correspond to the recent blockhash on the input transaction. */
  lastValidBlockHeight: bigint;
  /** Supply only when the transaction has no corresponding budget instruction. */
  computeUnitLimit?: number;
  loadedAccountsDataSizeLimit?: number;
};

function extractBudget(instructions: TransactionInstruction[], options: V1ConversionOptions) {
  let { computeUnitLimit, loadedAccountsDataSizeLimit } = options;
  let price: bigint | undefined;
  let heapSize: number | undefined;
  const programInstructions = [];
  for (const ix of instructions) {
    if (!ix.programId.equals(ComputeBudgetProgram.programId)) {
      programInstructions.push(fromLegacyTransactionInstruction(ix));
      continue;
    }
    if (ix.keys.length) throw new Error("Unexpected compute budget accounts");
    const budget = decodeComputeBudgetInstruction(ix);
    switch (budget.instructionType) {
      case "SetComputeUnitPrice":
        if (price !== undefined) throw new Error("Duplicate compute unit price");
        price = BigInt(budget.microLamports);
        break;
      case "SetComputeUnitLimit":
        if (computeUnitLimit !== undefined) throw new Error("Duplicate compute unit limit");
        computeUnitLimit = budget.units;
        break;
      case "SetLoadedAccountsDataSizeLimit":
        if (loadedAccountsDataSizeLimit !== undefined) throw new Error("Duplicate loaded account limit");
        loadedAccountsDataSizeLimit = budget.accountDataSizeLimit;
        break;
      case "RequestHeapFrame":
        if (heapSize !== undefined) throw new Error("Duplicate heap request");
        heapSize = budget.bytes;
        if (heapSize < 32768 || heapSize > 262144 || heapSize % 1024 !== 0) throw new Error("Invalid heap size");
        break;
      default:
        throw new Error("Deprecated RequestUnits instructions cannot be converted to V1");
    }
  }
  if (!computeUnitLimit || !Number.isInteger(computeUnitLimit) || computeUnitLimit < 1 || computeUnitLimit > 1_400_000)
    throw new RangeError("Expected a compute unit limit between 1 and 1400000");
  if (
    !loadedAccountsDataSizeLimit ||
    !Number.isInteger(loadedAccountsDataSizeLimit) ||
    loadedAccountsDataSizeLimit < 1 ||
    loadedAccountsDataSizeLimit > 0xffffffff
  )
    throw new RangeError("Expected a positive u32 loaded accounts data limit");

  const config: TransactionConfig = { computeUnitLimit, loadedAccountsDataSizeLimit };
  if (heapSize !== undefined) config.heapSize = heapSize;
  if (price !== undefined) {
    const fee = (price * BigInt(computeUnitLimit) + 999_999n) / 1_000_000n;
    if (fee > 0xffffffffffffffffn) throw new RangeError("Priority fee exceeds u64");
    config.priorityFeeLamports = fee;
  }
  return { config, programInstructions };
}

/**
 * Convert an unsigned marginfi transaction before asking the wallet to sign.
 * Decompile with the attached lookup tables so V1 can inline their addresses.
 * Rebuilding an already signed message would invalidate every signature.
 */
export function toV1TransactionMessage(tx: SolanaTransaction, options: V1ConversionOptions) {
  if (isV0Tx(tx)) {
    if (tx.version !== 0) throw new Error("Expected a V0 transaction");
    if (tx.signatures.some((signature) => signature.some(Boolean))) throw new Error("Expected an unsigned transaction");
  } else {
    if (tx.signatures.some(({ signature }) => signature !== null)) throw new Error("Expected an unsigned transaction");
    if (tx.nonceInfo) throw new Error("Durable nonce transactions are unsupported");
  }
  const { instructions, recentBlockhash, payerKey } = isV0Tx(tx)
    ? decompileV0Transaction(tx, tx.addressLookupTables ?? [])
    : { instructions: tx.instructions, recentBlockhash: tx.recentBlockhash, payerKey: tx.feePayer };
  if (!payerKey || !recentBlockhash) throw new Error("Missing fee payer or recent blockhash");
  if (
    instructions.some(
      (ix) =>
        ix.programId.equals(SystemProgram.programId) &&
        SystemInstruction.decodeInstructionType(ix) === "AdvanceNonceAccount"
    )
  )
    throw new Error("Durable nonce transactions are unsupported");

  const { config, programInstructions } = extractBudget(instructions, options);
  // Flash loans embed the index of the end instruction. Removing budget
  // instructions can also shift cross-instruction signature references.
  if (
    programInstructions.length !== instructions.length &&
    instructions.some(
      (ix) =>
        ix.keys.some((key) => key.pubkey.equals(SYSVAR_INSTRUCTIONS_PUBKEY)) ||
        ix.programId.equals(Ed25519Program.programId) ||
        ix.programId.equals(Secp256k1Program.programId)
    )
  )
    throw new Error("Cannot remove budget instructions from an index-sensitive transaction");
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(address(payerKey.toBase58()), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash(recentBlockhash),
          lastValidBlockHeight: options.lastValidBlockHeight,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(programInstructions, m),
    (m) => setTransactionMessageConfig(config, m)
  );
  assertIsTransactionMessageWithinSizeLimit(message);
  return { message, signers: tx.signers, type: tx.type };
}
