/**
 * Verifies that a Nano (XNO) send to the marketplace account happened and is
 * confirmed, before anything is credited. Pure: no database, no dependency,
 * and the node calls go through an injected `fetch`, so tests run offline.
 *
 * What it deliberately does not do (left to the Phase 5 ledger, #37): quotes
 * and their expiry, the top-up row, and the UNIQUE(block_hash) constraint.
 * `excludeHashes` lets the caller pass hashes it has already credited, but
 * the database index stays the real guard against a double mint.
 *
 * Amounts are raw units (1 XNO = 10^30 raw). They are handled as `bigint`
 * and persisted as text: a signed 64-bit INTEGER column overflows above
 * 2^63 - 1 raw, about 9.22 XNO, and a JS number is exact only to 2^53.
 */

export const RAW_PER_XNO = 10n ** 30n;

/** Total supply is 133,248,297 XNO, so no real amount needs more than 2^128 - 1 raw. */
const MAX_RAW = (1n << 128n) - 1n;

const ADDRESS_RE = /^(?:nano|xrb)_([13][13456789abcdefghijkmnopqrstuwxyz]{59})$/;
const HASH_RE = /^[0-9A-F]{64}$/;

export type NanoSendInput = {
  /** The marketplace account that must receive the send. */
  account: string;
  /** A known send block hash. Without it, the account's receivable entries are searched. */
  hash?: string;
  /** Smallest amount that counts, in raw. */
  minimumRaw: bigint;
  fetcher: typeof fetch;
  /** Independent node endpoints; each one is asked and all must agree. */
  rpcUrls: string[];
  /** How many endpoints must answer and agree. Defaults to 2. */
  quorum?: number;
  /** Hashes the caller has already credited; they are never returned again. */
  excludeHashes?: Iterable<string>;
  /** Abort a node call after this many milliseconds. Defaults to 10 000. */
  timeoutMs?: number;
};

export type NanoSendConfirmed = {
  confirmed: true;
  blockHash: string;
  sender: string;
  amountRaw: bigint;
  /** `amountRaw` as decimal text, the form to store. */
  amountText: string;
  /** Endpoints that reported the block as confirmed. Store them with the credit. */
  rpcUrls: string[];
  observedAt: string;
};

export type NanoSendRefusal = {
  confirmed: false;
  reason:
    | "not_found"
    | "duplicate"
    | "not_a_send"
    | "wrong_recipient"
    | "below_minimum"
    | "not_confirmed"
    | "disagreement"
    | "no_quorum";
  blockHash?: string;
  detail?: string;
};

export type NanoSendResult = NanoSendConfirmed | NanoSendRefusal;

/** Parses a raw amount from node JSON or a stored text column. Never goes through `Number`. */
export function parseRaw(text: unknown): bigint {
  if (typeof text !== "string" || !/^\d{1,39}$/.test(text)) {
    throw new Error(`invalid raw amount: ${String(text)}`);
  }
  const raw = BigInt(text);
  if (raw > MAX_RAW) throw new Error(`raw amount out of range: ${text}`);
  return raw;
}

/** Canonical `nano_` form of an address, or null when the text is not one. */
export function normalizeAccount(text: string): string | null {
  const m = ADDRESS_RE.exec(text.trim().toLowerCase());
  return m ? `nano_${m[1]}` : null;
}

type BlockView = {
  rpcUrl: string;
  confirmed: boolean;
  subtype: string;
  recipient: string | null;
  sender: string | null;
  amountRaw: bigint;
};

async function rpc(
  fetcher: typeof fetch,
  url: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const res = await fetcher(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  const json = (await res.json()) as Record<string, unknown>;
  if (typeof json.error === "string") throw new Error(`${url}: ${json.error}`);
  return json;
}

async function blockInfo(
  fetcher: typeof fetch,
  url: string,
  hash: string,
  timeoutMs: number,
): Promise<BlockView> {
  const json = await rpc(fetcher, url, { action: "block_info", json_block: "true", hash }, timeoutMs);
  const contents = (json.contents ?? {}) as Record<string, unknown>;
  return {
    rpcUrl: url,
    confirmed: json.confirmed === "true" || json.confirmed === true,
    subtype: String(json.subtype ?? contents.type ?? ""),
    recipient: normalizeAccount(String(contents.link_as_account ?? "")),
    sender: normalizeAccount(String(json.block_account ?? "")),
    amountRaw: parseRaw(json.amount),
  };
}

/**
 * Finds a receivable send of at least `minimumRaw` on the account and returns
 * its hash with the amount and source the receivable entry reports.
 */
async function findReceivable(
  input: NanoSendInput,
  url: string,
  exclude: Set<string>,
  timeoutMs: number,
): Promise<{ hash: string; amountRaw: bigint; sender: string | null } | null> {
  const json = await rpc(
    input.fetcher,
    url,
    {
      action: "receivable",
      account: input.account,
      count: "100",
      threshold: input.minimumRaw.toString(),
      source: "true",
    },
    timeoutMs,
  );
  const blocks = json.blocks;
  if (!blocks || typeof blocks !== "object") return null;
  for (const [hash, entry] of Object.entries(blocks as Record<string, unknown>)) {
    const upper = hash.toUpperCase();
    if (!HASH_RE.test(upper) || exclude.has(upper)) continue;
    const e = (entry ?? {}) as Record<string, unknown>;
    return { hash: upper, amountRaw: parseRaw(e.amount), sender: normalizeAccount(String(e.source ?? "")) };
  }
  return null;
}

export async function verifyNanoSend(input: NanoSendInput): Promise<NanoSendResult> {
  const account = normalizeAccount(input.account);
  if (!account) throw new Error("account is not a Nano address");
  if (input.minimumRaw <= 0n) throw new Error("minimumRaw must be positive");
  const quorum = input.quorum ?? 2;
  const urls = [...new Set(input.rpcUrls)];
  if (quorum < 1 || urls.length < quorum) {
    throw new Error(`need at least ${quorum} distinct rpcUrls, got ${urls.length}`);
  }
  const timeoutMs = input.timeoutMs ?? 10_000;
  const exclude = new Set([...(input.excludeHashes ?? [])].map((h) => h.toUpperCase()));

  let hash = input.hash?.toUpperCase();
  let pending: { amountRaw: bigint; sender: string | null } | null = null;
  if (hash !== undefined) {
    if (!HASH_RE.test(hash)) throw new Error("hash is not a block hash");
    if (exclude.has(hash)) return { confirmed: false, reason: "duplicate", blockHash: hash };
  } else {
    let found = null;
    for (const url of urls) {
      try {
        found = await findReceivable({ ...input, account }, url, exclude, timeoutMs);
        break;
      } catch {
        // try the next endpoint
      }
    }
    if (!found) return { confirmed: false, reason: "not_found" };
    hash = found.hash;
    pending = found;
  }

  const blockHash = hash;
  const settled = await Promise.allSettled(urls.map((u) => blockInfo(input.fetcher, u, blockHash, timeoutMs)));
  const views = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
  if (views.length < quorum) {
    return { confirmed: false, reason: "no_quorum", blockHash: hash, detail: `${views.length} of ${quorum} answered` };
  }

  const first = views[0];
  const same = views.every(
    (v) =>
      v.subtype === first.subtype &&
      v.recipient === first.recipient &&
      v.sender === first.sender &&
      v.amountRaw === first.amountRaw &&
      v.confirmed === first.confirmed,
  );
  if (!same) return { confirmed: false, reason: "disagreement", blockHash: hash };
  if (pending && (pending.amountRaw !== first.amountRaw || (pending.sender && pending.sender !== first.sender))) {
    return { confirmed: false, reason: "disagreement", blockHash: hash, detail: "receivable entry and block differ" };
  }

  if (first.subtype !== "send") return { confirmed: false, reason: "not_a_send", blockHash: hash };
  if (first.recipient !== account) return { confirmed: false, reason: "wrong_recipient", blockHash: hash };
  if (first.amountRaw < input.minimumRaw) return { confirmed: false, reason: "below_minimum", blockHash: hash };
  if (!first.confirmed || !first.sender) return { confirmed: false, reason: "not_confirmed", blockHash: hash };

  return {
    confirmed: true,
    blockHash: hash,
    sender: first.sender,
    amountRaw: first.amountRaw,
    amountText: first.amountRaw.toString(),
    rpcUrls: views.map((v) => v.rpcUrl),
    observedAt: new Date().toISOString(),
  };
}
