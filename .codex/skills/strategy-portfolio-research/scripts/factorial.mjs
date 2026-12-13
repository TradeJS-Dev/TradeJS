import assert from 'node:assert/strict';

// Only permute eligible IDs. A native selector may omit approved offers
// without features. Reintroducing those changes two factors at once.
export function factorialSelection(arm, priority, batch, native) {
  assert(['A', 'B', 'C', 'D'].includes(arm), 'unknown arm');
  const order = new Map(priority.map((name, i) => [name, i]));
  const offers = new Map(batch.candidates.map(c => [c.id, c]));
  assert.equal(order.size, priority.length, 'duplicate strategy');
  assert.equal(offers.size, batch.candidates.length, 'duplicate offer');
  const ranked = [...native.ranked];
  assert.equal(new Set(ranked).size, ranked.length, 'duplicate rank');
  for (const id of ranked) {
    const offer = offers.get(id);
    assert(offer?.gate.approved && order.has(offer.strategy), 'invalid rank');
  }
  for (const p of native.pending) assert(offers.has(p.candidateId), 'unknown pending offer');
  if (arm === 'A' || arm === 'C') {
    ranked.sort((left, right) => {
      const a = offers.get(left);
      const b = offers.get(right);
      return order.get(a.strategy) - order.get(b.strategy) ||
        a.symbol.localeCompare(b.symbol) || String(left).localeCompare(String(right));
    });
  }
  return { ...native, ranked, pending: arm === 'C' || arm === 'D' ? native.pending : [] };
}
