import { Connection, Transaction } from "@solana/web3.js";
import { MEMO_PROGRAM_ID, Wallet } from "@mrgnlabs/mrgn-common";
import { address, getPublicKeyFromAddress } from "@solana/addresses";
import { isSignatureBytes, signatureBytes, verifySignature } from "@solana/keys";
import { SignMessagePayload } from "../types/auth.types";

export function generateNonce(): string {
  return crypto.randomUUID();
}

// Create a function to generate a user-friendly message string
export function createSignatureMessage(walletAddress: string): string {
  return `Welcome to marginfi!

Sign this message to securely authenticate your wallet.

This request will not trigger a transaction or require amy fees.

Wallet: ${walletAddress.slice(0, 6)}...${walletAddress.slice(-4)}
`;
}

export function generateSignMessage(walletAddress: string): SignMessagePayload {
  const nonce = generateNonce();
  const timestamp = Date.now();

  const payload: SignMessagePayload = {
    nonce,
    walletAddress,
    timestamp,
    formattedMessage: createSignatureMessage(walletAddress),
  };

  return payload;
}

/** Verify the exact message used by the wallet signMessage flow. */
export async function verifyWalletMessageSignature(walletAddress: string, signature: Uint8Array): Promise<boolean> {
  try {
    if (!isSignatureBytes(signature)) return false;
    const bytes = signatureBytes(new Uint8Array(signature));
    const publicKey = await getPublicKeyFromAddress(address(walletAddress));
    const message = new TextEncoder().encode(createSignatureMessage(walletAddress));
    return await verifySignature(publicKey, bytes, message);
  } catch {
    return false;
  }
}

export async function signTransactionWithMemoForAuth(
  wallet: Wallet,
  messageToSign: string,
  connection: Connection
): Promise<{ signature: string }> {
  try {
    const transaction = new Transaction();
    -transaction.add({
      keys: [],
      programId: MEMO_PROGRAM_ID,
      data: Buffer.from(messageToSign, "utf-8"),
    });

    const { blockhash } = await connection.getLatestBlockhash();
    transaction.recentBlockhash = blockhash;
    transaction.feePayer = wallet.publicKey;

    const signedTransaction = await wallet.signTransaction(transaction);

    const serializedTransaction = signedTransaction.serialize();
    const signature = Buffer.from(serializedTransaction).toString("base64");

    return {
      signature,
    };
  } catch (error) {
    console.error("Error signing transaction with memo:", error);
    throw error;
  }
}
