// Post-quantum keys and signatures, the light client and the payment protocol. The wallet page
// loads this chunk on the first network action. The simulation has its own isolated worker.
import { createNobleBackend } from '@qubitcent/core';

export { QC_SUITE_1 } from '@qubitcent/core';
export {
  backupFileA, backupFileB, buildTx, confirmAndBroadcast, encryptBackup, generateWalletKeys, openEncryptedBackups,
  pinWalletNetwork, requireMatchingTxId, reviewTransfer, transferFeeBounds, verifyWalletAccount, verifyWalletReceipt,
} from '@qubitcent/wallet';

export const backend = createNobleBackend();
