import { describe, expect, it, jest } from "@jest/globals";
import { generateKeyPairSync, sign } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { createSignatureMessage, verifyWalletMessageSignature } from "./auth-crypto.utils";

jest.mock("@mrgnlabs/mrgn-common", () => ({}));

function signer() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { x } = publicKey.export({ format: "jwk" });
  const address = new PublicKey(Buffer.from(x!, "base64url")).toBase58();
  const signature = sign(null, Buffer.from(createSignatureMessage(address)), privateKey);
  return { address, signature };
}

describe("wallet message verification", () => {
  it("accepts the exact bytes signed by the wallet in a base64 request", async () => {
    const { address, signature } = signer();
    const decoded = Buffer.from(signature.toString("base64"), "base64");
    expect(await verifyWalletMessageSignature(address, decoded)).toBe(true);
    expect(await verifyWalletMessageSignature(address, new Uint8Array(decoded))).toBe(true);
  });

  it("rejects signatures for another wallet and invalid input", async () => {
    const { address, signature } = signer();
    expect(await verifyWalletMessageSignature(signer().address, signature)).toBe(false);
    expect(await verifyWalletMessageSignature("invalid wallet", signature)).toBe(false);
    expect(await verifyWalletMessageSignature(address, signature.subarray(1))).toBe(false);
  });
});

it("verifies the supplied bytes even if a caller reuses the buffer after the call", async () => {
  const { address, signature } = signer();
  const result = verifyWalletMessageSignature(address, signature);
  signature.fill(0);
  expect(await result).toBe(true);
});
