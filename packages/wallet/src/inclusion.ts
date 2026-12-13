/** A mempool entry is only a reason to wait. Never treat it as evidence of inclusion. */
export async function locateTransaction(
  id: string,
  read: () => Promise<Record<string, unknown>>,
  wait?: () => Promise<void>,
) {
  for (let attempt = 0; ; attempt++) {
    const row = await read();
    if (row.txIdHex !== id) throw new Error('Transaction ID mismatch');
    if (row.pending === undefined || row.pending === false) return row;
    if (Object.hasOwn(row, 'proof')) throw new Error('Pending transaction cannot contain a receipt proof');
    if (row.pending !== true || !wait || attempt >= 10) throw new Error('Transaction inclusion is pending or unknown');
    await wait();
  }
}

/** The committed execution must respect both the sender's signed cap and the pinned chain price. */
export function checkReceiptCharge(result: { fee: bigint; weight: bigint }, maxFee: bigint, basePrice: bigint) {
  if (result.fee > maxFee || result.fee !== result.weight * basePrice) throw new Error('Inconsistent execution charge');
}
