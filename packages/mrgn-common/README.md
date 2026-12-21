# marginfi client

- Install: `yarn`
- Run: `yarn dev`

## Convert unsigned transactions to Solana V1

Install the optional peers `@solana/kit@^8.7.0` and `@solana/compat@^8.7.0`
with Node 20.18 or newer. Import the adapter separately when using a
V1-capable wallet and cluster.

```ts
import { toV1TransactionMessage } from "@mrgnlabs/mrgn-common/dist/kit";

const { message, signers } = toV1TransactionMessage(transaction, {
  lastValidBlockHeight: BigInt(latest.lastValidBlockHeight),
  loadedAccountsDataSizeLimit: 4_000_000,
});
```

Use the expiry from the same blockhash as the input. Supply a compute unit
limit and a loaded account data limit in bytes, either as instructions or
as options. The adapter converts a per-unit price into a total priority fee
rounded up to whole lamports. V0 inputs need their lookup tables attached
to `transaction.addressLookupTables`. Collect the wallet and additional signer
signatures on the new message. Signed inputs and durable nonces are rejected.
The adapter also rejects budget removal when other instructions can depend on their indices, such as flash loans.
