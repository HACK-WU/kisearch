// Process-local only. A lease is scoped to one authenticated owner and one reporting credential.
type Lease = {
  owner: string;
  source: string;
  expires: number;
  inputs: Map<number, string>;
  timer: NodeJS.Timeout;
};
export const DEBUG_HOURS: readonly number[] = [0, 1, 6, 24];
const leases = new Map<string, Lease>();
export function clearDebug(key: string) {
  const lease = leases.get(key);
  if (lease) {
    clearTimeout(lease.timer);
    lease.inputs.clear();
    leases.delete(key);
  }
}
export function inputDebug(key: string, owner: string, source: string, hours?: number, seq?: number) {
  const now = Date.now();
  if (hours !== undefined) {
    if (!DEBUG_HOURS.includes(hours)) throw Error('INVALID_DURATION');
    clearDebug(key);
    if (hours) {
      const ttl = hours * 3600000;
      leases.set(key, {
        owner,
        source,
        expires: now + ttl,
        inputs: new Map(),
        timer: setTimeout(() => clearDebug(key), ttl).unref(),
      });
    }
  }
  const lease = leases.get(key);
  if (!lease || lease.owner !== owner || lease.source !== source || lease.expires <= now)
    return { expires: 0, seqs: [] };
  return {
    expires: lease.expires,
    seqs: [...lease.inputs.keys()],
    ...(seq === undefined ? {} : { text: lease.inputs.get(seq) }),
  };
}
export function captureDebug(key: string, source: string, seq: number, redacted: string) {
  const lease = leases.get(key);
  if (!lease) return;
  if (lease.expires <= Date.now() || lease.source !== source) return clearDebug(key);
  if (lease.inputs.size >= 100) lease.inputs.delete(lease.inputs.keys().next().value!);
  lease.inputs.set(seq, redacted);
}
