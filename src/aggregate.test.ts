import { describe, expect, test } from "vitest";
import { exactSum } from "./aggregate.js";

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("exactSum", () => {
  test("known cases", () => {
    expect(exactSum([])).toBe(0);
    expect(exactSum([0.1, 0.2, 0.3])).toBe(0.6);
    expect(exactSum([1e100, 1, -1e100])).toBe(1);
    expect(exactSum(Array(10).fill(0.1))).toBe(1);
    expect(exactSum([2 ** 53, 1, 1])).toBe(2 ** 53 + 2);
    expect(Object.is(exactSum([1, -1]), 0)).toBe(true);
  });

  test("matches a correctly rounded BigInt reference in every order", () => {
    const rand = prng(7);
    for (let trial = 0; trial < 200; trial++) {
      const values: number[] = [];
      let exact = 0n;
      for (let i = 0; i < 1 + Math.floor(rand() * 30); i++) {
        const m = Math.floor(rand() * 2 ** 53) * (rand() < 0.5 ? -1 : 1);
        const k = Math.floor(rand() * 61) - 40;
        values.push(m * 2 ** k);
        exact += BigInt(m) * 2n ** BigInt(k + 40);
      }
      const expected = Number(exact) / 2 ** 40 + 0;
      expect(exactSum(values)).toBe(expected);
      const shuffled = [...values].sort(() => rand() - 0.5);
      expect(exactSum(shuffled)).toBe(expected);
    }
  });
});
