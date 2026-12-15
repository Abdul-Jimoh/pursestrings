import { describe, expect, it } from "vitest";
import { parseWork, tidyWork, workProblem } from "./board";

describe("report forms", () => {
  it("say what's missing instead of only greying the button out", () => {
    expect(workProblem("ddddd")).toMatch(/Start with scam:/);
    expect(workProblem("scam:")).toMatch(/address right after scam:/);
    expect(workProblem("scam: ddddd")).toMatch(/space after the address, then your evidence/);
    expect(workProblem("scam:sh0p.testnet")).toMatch(/your evidence/);
    expect(workProblem(`scam:a.testnet ${"x".repeat(260)}`)).toMatch(/256 bytes/);
  });

  it("forgive a space after scam: or a capital S, and send the strict form", () => {
    for (const typed of ["scam: sh0p.testnet imitates shop", "Scam:sh0p.testnet imitates shop"]) {
      expect(workProblem(typed)).toBeNull();
      expect(tidyWork(typed)).toBe("scam:sh0p.testnet imitates shop");
      expect(parseWork(tidyWork(typed))).toEqual({
        address: "sh0p.testnet",
        evidence: "imitates shop",
      });
    }
  });
});
