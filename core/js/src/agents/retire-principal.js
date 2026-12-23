const min = (a, b) => a < b ? a : b;

// Relief is a small part of a repayment and its mark drifts between quote and
// settlement. Accept a tenth less instead of losing the repayment.
const options = { reliefSlippageBp: 1000 };

/** Retire up to `limit` of one facility from BUCK already in the wallet.
 *  One repayment may claim relief up to a tenth of the Jubilee fund's cash.
 *  Stay a tenth under that limit, since it moves before settlement. A
 *  reverted settlement cancels its authorization and waits for another day. */
export async function retirePrincipal(world, owner, id, limit) {
  const { session, netCreditOps: ops } = world;
  const plan = await ops.planReduction(owner, id, limit, options);
  if (plan.reason !== "ready") return { retired: 0n, premiumNominal: 0n, status: plan.reason };
  const amount = plan.principal < limit ? plan.principal * 9n / 10n : limit;
  if (!amount) return { retired: 0n, premiumNominal: 0n, status: "too-small" };
  const deadline = (await session.client.getBlock()).timestamp + 3600n;
  const done = await ops.retireHousehold(owner, [id], min(amount, limit), deadline, options);
  if (done.status === "authorization-pending") {
    if (!done.pendingReverted) throw new Error("Repayment outcome needs reconciliation");
    if (done.pendingPhase === "settlement") await ops.cancelReduction(owner, id);
    return { ...done, status: "deferred" };
  }
  return done;
}
