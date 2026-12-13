// QC-SUITE-1 wire format. Each transaction includes the header, both
// signatures, the suite ID and a flag. A batch also has a u16 output count.
const envelope = 192 + 3_309 + 16_224 + 2 + 1;
const output = 48 + 16; // Account ID and amount.

export function batchSize(recipients: number, firstSpend: boolean) {
  if (!Number.isInteger(recipients) || recipients < 2 || recipients > 32) {
    throw new RangeError('Choose between 2 and 32 recipients');
  }
  // The same sender reveals its public keys only on its first transaction.
  const reveal = firstSpend ? 2_002 : 0;
  const singles = (envelope + output) * recipients + reveal;
  const batch = envelope + 2 + output * recipients + reveal;
  return { singles, batch, saved: 100 * (singles - batch) / singles };
}
