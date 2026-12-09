import { describe, expect, it } from "vitest";
import { baseLabel, byQuarter, causes, flatten, allGroupIds, movers, periodOptions, spendEffect, sum, tree } from "./aggregate";
import { eur, num, pct } from "./format";
import type { Line } from "./types";

const line = (p: Partial<Line>): Line => ({
  key: "K1", quarter: "FY27-Q1", material: "Material A", category: "Cat A", site: "S1", country: "C1", supplier: "Supplier 1",
  payment_term: "N30", uom: "KG", org_currency: "EUR", local_currency: "EUR", buyer: "Buyer 1",
  price_source: "", forecast_price_rmpm: 0, final_net_index: 0, embedded_factor: 1, forecast_price: 0, prev_price_oc: 0,
  coc_movement: 0, qoq_movement: 0, nmci_pre_validation: 0, coc_outlier: false, nmci_outlier: false, approved: false,
  base_price: 10, base_volume: 100, base_spend: 1000, cur_price: 11, cur_volume: 110, cur_spend: 1210,
  price: -110, volume: -100, direct_fx: 0, embedded_fx: 0, nmci: -110, unexplained: 0, excluded_spend: 0,
  validation: 0, churn: false, actualised: false, cause: null, ...p,
});

describe("aggregate", () => {
  it("reconciles: base + spend effects = current", () => {
    const s = sum([line({}), line({ key: "K2", unexplained: 50, cur_spend: 1160, cause: "Code churn" })]);
    const effects = (["volume", "nmci", "direct_fx", "embedded_fx", "unexplained"] as const).reduce((a, m) => a + spendEffect(s, m), 0);
    expect(s.base_spend + effects).toBeCloseTo(s.cur_spend);
    expect(s.flagged).toBe(1);
  });

  it("builds a tree whose groups sum their children", () => {
    const ls = [line({}), line({ key: "K2", material: "Material B" }), line({ key: "K3", category: "Cat B" })];
    const t = tree(ls, ["category", "material"]);
    expect(t.map((n) => n.label).sort()).toEqual(["Cat A", "Cat B"]);
    const a = t.find((n) => n.label === "Cat A")!;
    expect(a.sums.cur_spend).toBe(2420);
    expect(a.children.reduce((x, c) => x + c.sums.cur_spend, 0)).toBe(2420);
    expect(flatten(t, new Set()).length).toBe(2);
    expect(flatten(t, new Set(allGroupIds(t))).length).toBe(2 + 3 + 3);
  });

  it("offers only comparable periods", () => {
    const qs = ["FY26-Q1", "FY26-Q2", "FY26-Q3", "FY26-Q4", "FY27-Q1", "FY27-Q2"];
    expect(periodOptions(qs, "yoy").map((p) => p.id)).toEqual(["FY27", "FY27-Q1", "FY27-Q2"]);
    expect(periodOptions(qs, "qoq")[0].quarters).toEqual(["FY26-Q2", "FY26-Q3", "FY26-Q4"]);
    expect(periodOptions(qs, "coc")[0].label).toBe("FY26 full year");
  });

  it("labels the base", () => {
    const p = periodOptions(["FY26-Q1", "FY27-Q1"], "yoy").find((x) => x.id === "FY27-Q1");
    expect(baseLabel("yoy", "Oct-26", null, p)).toBe("Oct-26 · FY26 Q1");
  });

  it("ranks movers by size and groups quarters and causes", () => {
    const ls = [line({}), line({ key: "K2", nmci: 500 }), line({ key: "K3", quarter: "FY27-Q2", cause: "New key", unexplained: 30 })];
    expect(movers(ls, "key", "nmci")[0].label).toBe("K2");
    expect(byQuarter(ls, ["FY27-Q1", "FY27-Q2"]).map((q) => q.sums.lines)).toEqual([2, 1]);
    expect(causes(ls)).toEqual([{ cause: "New key", amount: -30, count: 1 }]);
  });
});

describe("format", () => {
  it("formats money", () => {
    expect(eur(34602133)).toBe("€34.60M");
    expect(eur(-356279, true)).toBe("−€356k");
    expect(eur(5679, true)).toBe("+€5.7k");
    expect(num(-1234567.4)).toBe("−1,234,567");
    expect(num(1234567, "k")).toBe("1,234.6");
    expect(pct(0.019)).toBe("+1.9%");
  });
});
