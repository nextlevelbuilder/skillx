import { describe, expect, it } from "vitest";
import { RAW_PER_XNO, normalizeAccount, parseRaw, verifyNanoSend } from "./nano-verify";

const SHOP = "nano_3i1aq1cchnmbn9x5rsbap8b15akfh7wj7pwskuzi7ahz8oq6cobd99d4r3b7";
const BUYER = "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";
const HASH_A = "A".repeat(64);
const HASH_B = "B".repeat(64);
const NODE_1 = "https://node-one.example/rpc";
const NODE_2 = "https://node-two.example/rpc";

type Block = { amount: string; confirmed: boolean; subtype?: string; to?: string; from?: string };
type Node = { blocks: Record<string, Block>; receivable?: Record<string, { amount: string; source: string }>; down?: boolean };

/** A fake set of nodes answering `block_info` and `receivable` like the Nano RPC. */
function fakeNodes(nodes: Record<string, Node>): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const node = nodes[String(url)];
    if (!node || node.down) return new Response("bad gateway", { status: 502 });
    const body = JSON.parse(String(init?.body)) as Record<string, string>;
    if (body.action === "block_info") {
      const b = node.blocks[body.hash];
      if (!b) return Response.json({ error: "Block not found" });
      return Response.json({
        block_account: b.from ?? BUYER,
        amount: b.amount,
        confirmed: b.confirmed ? "true" : "false",
        subtype: b.subtype ?? "send",
        contents: { type: "state", link_as_account: b.to ?? SHOP },
      });
    }
    if (body.action === "receivable") {
      const threshold = BigInt(body.threshold);
      const blocks = Object.fromEntries(
        Object.entries(node.receivable ?? {}).filter(([, e]) => BigInt(e.amount) >= threshold),
      );
      return Response.json({ blocks: Object.keys(blocks).length ? blocks : "" });
    }
    return Response.json({ error: "unknown action" });
  }) as typeof fetch;
}

const tenXno = (10n * RAW_PER_XNO).toString();

describe("parseRaw", () => {
  it("keeps amounts above the 64-bit limit (about 9.22 XNO) exact", () => {
    const raw = parseRaw(tenXno);
    expect(raw).toBe(10_000_000_000_000_000_000_000_000_000_000n);
    expect(raw > 2n ** 63n - 1n).toBe(true);
    expect(raw.toString()).toBe(tenXno);
    // The same text through Number is already wrong.
    expect(BigInt(Number(tenXno)).toString()).not.toBe(tenXno);
  });

  it("refuses non-integer text and numbers", () => {
    expect(() => parseRaw("1.5")).toThrow();
    expect(() => parseRaw("-1")).toThrow();
    expect(() => parseRaw(1000 as unknown)).toThrow();
    expect(() => parseRaw("9".repeat(40))).toThrow();
  });
});

describe("normalizeAccount", () => {
  it("maps xrb_ to nano_ and refuses other text", () => {
    expect(normalizeAccount(SHOP.replace("nano_", "xrb_"))).toBe(SHOP);
    expect(normalizeAccount("nano_2abc")).toBeNull();
    expect(normalizeAccount("0x0000000000000000000000000000000000000000")).toBeNull();
  });
});

describe("verifyNanoSend", () => {
  it("credits a send confirmed by both nodes, as text-safe raw", async () => {
    const block = { amount: tenXno, confirmed: true };
    const result = await verifyNanoSend({
      account: SHOP,
      hash: HASH_A,
      minimumRaw: RAW_PER_XNO,
      rpcUrls: [NODE_1, NODE_2],
      fetcher: fakeNodes({ [NODE_1]: { blocks: { [HASH_A]: block } }, [NODE_2]: { blocks: { [HASH_A]: block } } }),
    });
    expect(result).toMatchObject({ confirmed: true, blockHash: HASH_A, sender: BUYER, amountText: tenXno });
    expect(result.confirmed && result.rpcUrls).toEqual([NODE_1, NODE_2]);
  });

  it("takes the hash, amount and sender from the receivable entry when no hash is given", async () => {
    const receivable = { [HASH_A]: { amount: "5" + "0".repeat(29), source: BUYER } };
    const block = { amount: "5" + "0".repeat(29), confirmed: true };
    const result = await verifyNanoSend({
      account: SHOP,
      minimumRaw: RAW_PER_XNO / 10n,
      rpcUrls: [NODE_1, NODE_2],
      fetcher: fakeNodes({
        [NODE_1]: { blocks: { [HASH_A]: block }, receivable },
        [NODE_2]: { blocks: { [HASH_A]: block } },
      }),
    });
    expect(result).toMatchObject({ confirmed: true, blockHash: HASH_A, amountRaw: 5n * 10n ** 29n });
  });

  it("refuses an entry whose receivable amount and block amount differ", async () => {
    const result = await verifyNanoSend({
      account: SHOP,
      minimumRaw: 1n,
      rpcUrls: [NODE_1, NODE_2],
      fetcher: fakeNodes({
        [NODE_1]: { blocks: { [HASH_A]: { amount: "1", confirmed: true } }, receivable: { [HASH_A]: { amount: "2", source: BUYER } } },
        [NODE_2]: { blocks: { [HASH_A]: { amount: "1", confirmed: true } } },
      }),
    });
    expect(result).toMatchObject({ confirmed: false, reason: "disagreement" });
  });

  it("never returns a block hash that was already credited", async () => {
    const block = { amount: tenXno, confirmed: true };
    const nodes = fakeNodes({
      [NODE_1]: { blocks: { [HASH_A]: block, [HASH_B]: block }, receivable: { [HASH_A]: { amount: tenXno, source: BUYER } } },
      [NODE_2]: { blocks: { [HASH_A]: block, [HASH_B]: block } },
    });
    const base = { account: SHOP, minimumRaw: 1n, rpcUrls: [NODE_1, NODE_2], fetcher: nodes };
    // Lower-case input must not slip past an upper-case stored hash.
    expect(await verifyNanoSend({ ...base, hash: HASH_A.toLowerCase(), excludeHashes: [HASH_A] })).toEqual({
      confirmed: false,
      reason: "duplicate",
      blockHash: HASH_A,
    });
    expect(await verifyNanoSend({ ...base, excludeHashes: [HASH_A] })).toEqual({ confirmed: false, reason: "not_found" });
    // A second send of the same amount from the same account is its own block.
    expect(await verifyNanoSend({ ...base, hash: HASH_B, excludeHashes: [HASH_A] })).toMatchObject({ confirmed: true, blockHash: HASH_B });
  });

  it("returns unconfirmed when two nodes disagree", async () => {
    const result = await verifyNanoSend({
      account: SHOP,
      hash: HASH_A,
      minimumRaw: 1n,
      rpcUrls: [NODE_1, NODE_2],
      fetcher: fakeNodes({
        [NODE_1]: { blocks: { [HASH_A]: { amount: tenXno, confirmed: true } } },
        [NODE_2]: { blocks: { [HASH_A]: { amount: tenXno, confirmed: false } } },
      }),
    });
    expect(result).toEqual({ confirmed: false, reason: "disagreement", blockHash: HASH_A });
  });

  it("returns unconfirmed when only one of two nodes answers", async () => {
    const result = await verifyNanoSend({
      account: SHOP,
      hash: HASH_A,
      minimumRaw: 1n,
      rpcUrls: [NODE_1, NODE_2],
      fetcher: fakeNodes({ [NODE_1]: { blocks: { [HASH_A]: { amount: tenXno, confirmed: true } } }, [NODE_2]: { blocks: {}, down: true } }),
    });
    expect(result).toMatchObject({ confirmed: false, reason: "no_quorum" });
  });

  it("refuses sends to another account, below the minimum, or not yet confirmed", async () => {
    const check = (block: Block, minimumRaw = 1n) =>
      verifyNanoSend({
        account: SHOP,
        hash: HASH_A,
        minimumRaw,
        rpcUrls: [NODE_1, NODE_2],
        fetcher: fakeNodes({ [NODE_1]: { blocks: { [HASH_A]: block } }, [NODE_2]: { blocks: { [HASH_A]: block } } }),
      });
    expect(await check({ amount: tenXno, confirmed: true, to: BUYER })).toMatchObject({ reason: "wrong_recipient" });
    expect(await check({ amount: "10", confirmed: true }, 11n)).toMatchObject({ reason: "below_minimum" });
    expect(await check({ amount: tenXno, confirmed: false })).toMatchObject({ reason: "not_confirmed" });
    expect(await check({ amount: tenXno, confirmed: true, subtype: "receive" })).toMatchObject({ reason: "not_a_send" });
  });

  it("asks for two distinct nodes unless told otherwise", async () => {
    const fetcher = fakeNodes({});
    await expect(verifyNanoSend({ account: SHOP, hash: HASH_A, minimumRaw: 1n, rpcUrls: [NODE_1, NODE_1], fetcher })).rejects.toThrow(/distinct/);
  });
});
