import BigNumber from "bignumber.js";
import {
  LAMPORTS_PER_SOL,
  PublicKey,
  VersionedTransaction,
  TransactionInstruction,
  ComputeBudgetProgram,
  TransactionMessage,
} from "@solana/web3.js";
import {
  isV0Tx,
  decompileV0Transaction,
  decodeInstruction,
  TransactionBroadcastType,
  getTxSize,
  legacyTxToV0Tx,
  updateV0Tx,
  SolanaTransaction,
  getComputeBudgetUnits,
  addTransactionMetadata,
  TransactionArenaKeyMap,
} from "@mrgnlabs/mrgn-common";

import { MARGINFI_IDL, MarginfiIdlType } from "../../../idl";
import { makeTxPriorityIx } from "../../../models/account";
import { makePriorityFeeMicroIx } from "../../../utils";

// Temporary imports
export const MAX_TX_SIZE = 1232;
export const BUNDLE_TX_SIZE = 81;
export const PRIORITY_TX_SIZE = 44;

export function isFlashloan(tx: SolanaTransaction): boolean {
  if (isV0Tx(tx)) {
    const addressLookupTableAccounts = tx.addressLookupTables ?? [];
    const message = decompileV0Transaction(tx, addressLookupTableAccounts);
    const idl = { ...MARGINFI_IDL, address: new PublicKey(0) } as unknown as MarginfiIdlType;
    const decoded = message.instructions.map((ix) => decodeInstruction(idl, ix.data));
    return decoded.some((ix) => ix?.name.toLowerCase().includes("flashloan"));
  }
  //TODO: add legacy tx check
  return false;
}

export function isSecp256k1(tx: SolanaTransaction): boolean {
  if (isV0Tx(tx)) {
    const addressLookupTableAccounts = tx.addressLookupTables ?? [];
    const message = decompileV0Transaction(tx, addressLookupTableAccounts);
    const decoded = message.instructions.some((ix) =>
      ix.programId.equals(new PublicKey("KeccakSecp256k11111111111111111111111111111"))
    );
    return decoded;
  }
  //TODO: add legacy tx check
  return false;
}

function getFlashloanIndex(transactions: SolanaTransaction[]): number | null {
  for (const [index, transaction] of transactions.entries()) {
    if (isFlashloan(transaction)) {
      return index;
    }
  }
  return null;
}

function getSecp256k1Index(transactions: SolanaTransaction[]): number | null {
  for (const [index, transaction] of transactions.entries()) {
    if (isSecp256k1(transaction)) {
      return index;
    }
  }
  return null;
}

type FeeSettings = {
  priorityFeeMicro: number;
  bundleTipUi: number;
  feePayer: PublicKey;
  maxCapUi?: number;
};

/** Keep bids in micro-lamports per CU. Only convert the SOL cap, since
 * rounding the bid through whole lamports can erase a non-zero price. */
export function getCappedPriorityFee(priorityFeeMicro: number, cu = 1_400_000, maxCapUi?: number) {
  // The UI passes zero when the manual cap is disabled.
  const capUi = Math.min(maxCapUi || 0.1, 0.1);
  // A fractional lamport cannot be paid. Round the cap down before division
  // so rounding the network fee up to a whole lamport cannot exceed it.
  const capLamports = new BigNumber(capUi).times(LAMPORTS_PER_SOL).integerValue(BigNumber.ROUND_FLOOR).toNumber();
  const maxPrice = cu > 0 ? Math.floor((capLamports * 1_000_000) / cu) : 0;
  const microLamports = Math.min(Math.floor(priorityFeeMicro), maxPrice);
  const feeUi = Math.ceil((microLamports * cu) / 1_000_000) / LAMPORTS_PER_SOL;
  return { microLamports, feeUi };
}

/**
 * Formats a list of Solana transactions into versioned transactions, applying
 * necessary settings such as fees and blockhash. Optionally adds transaction tags.
 *
 * @param {SolanaTransaction[]} transactionsArg - The array of Solana transactions to format.
 * @param {TransactionBroadcastType} broadcastType - The type of transaction broadcast to use.
 * @param {string} blockhash - The recent blockhash to set for the transactions.
 * @param {FeeSettings} feeSettings - The settings for transaction fees, including priority fee and bundle tip.
 * @param {boolean} [addTransactionTags] - Optional flag to add transaction tags.
 * @returns {VersionedTransaction[]} - The array of formatted versioned transactions.
 */
export function formatTransactions(
  transactionsArg: SolanaTransaction[],
  broadcastType: TransactionBroadcastType,
  blockhash: string,
  feeSettings: FeeSettings,
  addTransactionTags?: boolean
): VersionedTransaction[] {
  let formattedTransactions: VersionedTransaction[] = [];
  const { priorityFeeMicro, bundleTipUi, feePayer, maxCapUi } = feeSettings;

  const flashloanIndex = getFlashloanIndex(transactionsArg);
  const secp256k1Index = getSecp256k1Index(transactionsArg);

  transactionsArg.forEach((tx) => {
    if (!isV0Tx(tx)) {
      tx.recentBlockhash = blockhash;
      tx.feePayer = feePayer;
    }
  });

  let transactions = addTransactionTags ? addTransactionTxTags(transactionsArg) : transactionsArg;

  const txSizes: number[] = transactions.map((tx) => getTxSize(tx));
  const dummyPriorityFeeIx = makePriorityFeeMicroIx(1);

  const priorityIxs: TransactionInstruction[] = [];
  const cuLimitIxs: (TransactionInstruction | undefined)[] = [];

  transactions.forEach((tx, idx) => {
    const cu = tx.unitsConsumed ? Math.min(tx.unitsConsumed + 50_000, 1_400_000) : getComputeBudgetUnits(tx);
    const { microLamports } = getCappedPriorityFee(priorityFeeMicro, cu, maxCapUi);
    priorityIxs.push(broadcastType === "BUNDLE" ? dummyPriorityFeeIx : makePriorityFeeMicroIx(microLamports));
    cuLimitIxs.push(cu ? ComputeBudgetProgram.setComputeUnitLimit({ units: cu }) : undefined);
  });

  const { bundleTipIx } = makeTxPriorityIx(
    feePayer,
    maxCapUi ? Math.min(bundleTipUi, maxCapUi) : bundleTipUi,
    broadcastType
  );

  let bundleTipIndex = broadcastType === "BUNDLE" ? -1 : null; // if index is -1 in the end, then add bundle tx
  const priorityFeeIndexes: number[] = [];

  for (let i = 0; i < txSizes.length; i++) {
    let baseTxSize = txSizes[i];

    if (flashloanIndex !== i) {
      if (bundleTipIndex === -1 && txSizes[i] + BUNDLE_TX_SIZE < MAX_TX_SIZE) {
        baseTxSize += BUNDLE_TX_SIZE;
        bundleTipIndex = i;
      }
    }

    if (flashloanIndex === i || baseTxSize + PRIORITY_TX_SIZE < MAX_TX_SIZE) {
      priorityFeeIndexes.push(i);
    }
  }

  // no space for bundle tip, so add seperate tx
  if (bundleTipIndex === -1 && bundleTipIx) {
    const bundleTipMessage = new TransactionMessage({
      instructions: [bundleTipIx],
      payerKey: feePayer,
      recentBlockhash: blockhash,
    });

    formattedTransactions.push(new VersionedTransaction(bundleTipMessage.compileToV0Message()));
  }

  for (const [index, transaction] of transactions.entries()) {
    const hasFlashloan = flashloanIndex !== null; // check if there is a flashloan
    const isTxFlashloan = hasFlashloan && flashloanIndex === index; // check if the tx is the flashloan tx
    const isTxSecp256k1 = secp256k1Index === index;

    const signers = transaction.signers ?? [];
    const addressLookupTables = transaction.addressLookupTables ?? [];

    const requiredIxs: TransactionInstruction[] = [
      ...(bundleTipIndex === index && bundleTipIx ? [bundleTipIx] : []),
      ...(priorityFeeIndexes.includes(index) ? [priorityIxs[index]] : []),
      ...(cuLimitIxs[index] ? [cuLimitIxs[index]] : []),
    ];

    let newTransaction: VersionedTransaction;

    if (isV0Tx(transaction)) {
      newTransaction = updateV0Tx(transaction, {
        addressLookupTables,
        additionalIxs: requiredIxs,
        blockhash,
        replaceOnly: isTxFlashloan,
        indexOffset: isTxSecp256k1 ? 1 : undefined,
      });
    } else {
      newTransaction = legacyTxToV0Tx(transaction, {
        addressLookupTables,
        additionalIxs: requiredIxs,
        blockhash,
        replaceOnly: isTxFlashloan,
        indexOffset: isTxSecp256k1 ? 1 : undefined,
      });
    }

    newTransaction.sign(signers);
    formattedTransactions.push(newTransaction);
  }

  return formattedTransactions;
}

function addTransactionTxTags(transactions: SolanaTransaction[]): SolanaTransaction[] {
  const txWithTags: SolanaTransaction[] = [];

  for (const [_, tx] of transactions.entries()) {
    let solanaTx: SolanaTransaction = tx;
    const arenaKey = TransactionArenaKeyMap[tx.type];

    if (arenaKey) {
      if (isV0Tx(solanaTx)) {
        console.log("tx", solanaTx);
        const addressLookupTableAccounts = solanaTx.addressLookupTables ?? [];
        const message = decompileV0Transaction(solanaTx, addressLookupTableAccounts);

        message.instructions[0].keys.push({
          pubkey: arenaKey,
          isSigner: false,
          isWritable: false,
        });
        solanaTx = addTransactionMetadata(
          new VersionedTransaction(message.compileToV0Message(tx.addressLookupTables)),
          {
            signers: solanaTx.signers,
            addressLookupTables: solanaTx.addressLookupTables,
            type: solanaTx.type,
            unitsConsumed: solanaTx.unitsConsumed,
          }
        );
      } else {
        solanaTx.instructions[0].keys.push({
          pubkey: arenaKey,
          isSigner: false,
          isWritable: false,
        });
      }
    }
    txWithTags.push(solanaTx);
  }
  return txWithTags;
}
