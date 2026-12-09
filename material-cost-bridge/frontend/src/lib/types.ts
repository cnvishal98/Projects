export type Mode = "coc" | "yoy" | "qoq";
export type Dim = "material" | "category" | "site" | "country" | "supplier" | "payment_term" | "uom" | "org_currency" | "local_currency" | "buyer";
export const DIMS: Dim[] = ["material", "category", "site", "country", "supplier", "payment_term", "uom", "org_currency", "local_currency", "buyer"];
export const DIM_LABEL: Record<Dim | "key", string> = {
  material: "Material", category: "Category", site: "Site", country: "Country", supplier: "Supplier",
  payment_term: "Payment term", uom: "UOM", org_currency: "Original currency", local_currency: "Local currency", buyer: "Buyer", key: "Key",
};
export const MODE_LABEL: Record<Mode, string> = { coc: "Cycle on cycle", yoy: "Year on year", qoq: "Quarter on quarter" };

export interface Meta {
  source: string;
  is_demo: boolean;
  model_run: boolean;
  loaded_at: string;
  row_count: number;
  key_count: number;
  cycles: string[];
  snapshot_cycles?: string[];   // loaded previous cycle snapshots: a base for cycle on cycle only
  quarters: string[];
  dimensions: Record<Dim, string[]>;
  actualised: Record<string, string[]>;
  updating?: boolean;   // figures are being recalculated after a change
}

/** One engine result line: key x quarter. Impacts use the Anaplan sign (positive = saving). */
export interface Line {
  key: string;
  quarter: string;
  material: string;
  category: string;
  site: string;
  country: string;
  supplier: string;
  payment_term: string;
  uom: string;
  org_currency: string;
  local_currency: string;
  buyer: string;          // who buys the key (Data screen); missing in the demo
  base_price: number;
  base_volume: number;
  base_spend: number;
  cur_price: number;
  cur_volume: number;
  cur_spend: number;
  price: number;
  volume: number;
  direct_fx: number;
  embedded_fx: number;
  nmci: number;
  unexplained: number;
  /** Spend of a price-validation outlier that Anaplan leaves out (its current spend is set to 0). */
  excluded_spend: number;
  validation: number;
  churn: boolean;
  actualised: boolean;
  cause: string | null;
  // Forecast Engine (04.02) trail, original currency
  price_source: string;
  forecast_price_rmpm: number;
  final_net_index: number;
  embedded_factor: number;
  forecast_price: number;
  prev_price_oc: number;
  coc_movement: number;
  qoq_movement: number;
  nmci_pre_validation: number;
  coc_outlier: boolean;
  nmci_outlier: boolean;
  approved: boolean;
  // NMCI breakdown (07.x 'Feedstock Impacts'), Anaplan sign; parts add up to nmci
  nmci_actualization?: number;
  nmci_contract_actualization?: number;
  nmci_baseline?: number;
  nmci_base_actualization?: number;
  nmci_feedstock?: number;
  nmci_conversion?: number;
  nmci_forex?: number;
  nmci_others?: number;
}

export type NmciPart = "actualization" | "contract_actualization" | "baseline" | "base_actualization" | "feedstock"
  | "conversion" | "forex" | "others";
const FEED: NmciPart[] = ["feedstock", "conversion", "forex", "others"];
/** Which parts each comparison reports, in its order. */
export const NMCI_PARTS: Record<Mode, NmciPart[]> = {
  coc: ["actualization", "contract_actualization", "baseline", ...FEED],
  yoy: ["base_actualization", ...FEED],
  qoq: ["actualization", "contract_actualization", ...FEED],
};
export const NMCI_LABEL: Record<NmciPart, string> = {
  actualization: "Actualisation", contract_actualization: "Contract actualisation", baseline: "Baseline",
  base_actualization: "Base actualisation", feedstock: "Feedstock", conversion: "Conversion cost",
  forex: "Forex in the index", others: "Others",
};
export const NMCI_HELP: Record<NmciPart, string> = {
  actualization: "Actual quarters: the actual price came in different from the base (after taking out currency).",
  contract_actualization: "Base quarter where a contract (CPE) price applies with an override: that quarter's price change.",
  baseline: "The starting-price gap at the base quarter (previous cycle versus now), carried into later quarters with the previous cycle's index.",
  base_actualization: "How actual prices in the four quarters before beat or missed the index path, carried forward to this quarter.",
  feedstock: "Raw material (feedstock) part of the cost model index, as loaded with the index.",
  conversion: "Conversion-cost part of the cost model index (energy, labour), as loaded with the index.",
  forex: "Currency part of the cost model index, minus the embedded FX that is shown as its own bar.",
  others: "The rest of NMCI: keys with no index parts loaded, keys without a cost model index, and price changes the index does not explain.",
};
export const nmciPart = (l: Line, p: NmciPart): number => (l[`nmci_${p}` as keyof Line] as number | undefined) ?? 0;

export type Driver = "volume" | "nmci" | "direct_fx" | "embedded_fx";
export type Metric = "change" | Driver;
export const DRIVERS: Driver[] = ["volume", "nmci", "direct_fx", "embedded_fx"];
export const METRIC_LABEL: Record<Metric | "unexplained" | "price", string> = {
  change: "Total change", volume: "Volume", nmci: "NMCI", direct_fx: "Direct FX", embedded_fx: "Embedded FX",
  unexplained: "Unexplained", price: "Price",
};
export const METRIC_HELP: Record<Metric | "unexplained", string> = {
  change: "Current spend minus base spend.",
  volume: "Volume change valued at the base price: (base volume − current volume) × base price. Also takes the base spend of new/lost keys and of price-validation outliers (whose current spend is set to 0).",
  nmci: "Net material cost impact: the price change that is not currency. Price impact − Direct FX − Embedded FX.",
  direct_fx: "Translation of original-currency spend into EUR at the new rate versus the base rate.",
  embedded_fx: "Currency embedded in local-currency prices (the embedded currency factor × spend), where the purchase currency is the local currency.",
  unexplained: "Spend change the rules leave unallocated: code churn, new keys in quarter on quarter, actual spend ≠ price × volume.",
};

export type SignMode = "spend" | "anaplan";
export type Filters = Record<Dim, string[]>;
export const NO_FILTERS: Filters = Object.fromEntries(DIMS.map((d) => [d, []])) as unknown as Filters;
