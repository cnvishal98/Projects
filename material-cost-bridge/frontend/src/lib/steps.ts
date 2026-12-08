/** The forecast cycle as a process: the landing page, the step bar and the "next step" links all read this. */
export type StepId = "master" | "input" | "review" | "reports" | "close";

export interface Step { id: StepId; n: number; title: string; short: string; who: string; what: string; how: string[] }

export const STEPS: Step[] = [
  {
    id: "master", n: 1, title: "Load the data", short: "Data", who: "Data team",
    what: "Bring in master data and this cycle's transaction data.",
    how: [
      "Master data: sites, GLIs and 5 Keys, kept up all year.",
      "Transaction data for the cycle: actuals, contract prices (CPE), exchange rates, forecast volume and the cost model index.",
      "Every load is checked and recalculates the forecast straight away.",
    ],
  },
  {
    id: "input", n: 2, title: "Buyer input", short: "Buyer input", who: "Buyers",
    what: "Correct forecast prices where buyers know better.",
    how: [
      "Override the forecast price of a 5 Key for a quarter (a new contract, a supplier letter).",
      "Every change needs a reason and is kept in the audit log.",
    ],
  },
  {
    id: "review", n: 3, title: "Check the forecast", short: "Check", who: "FP&A with buyers",
    what: "See only what needs attention: prices left out by the limits, missing prices, big jumps.",
    how: [
      "The app tests every forecast price against the limits by itself; nobody checks line by line.",
      "Fix an exception with a buyer override (step 2), then come back.",
    ],
  },
  {
    id: "reports", n: 4, title: "Reports", short: "Reports", who: "FP&A, procurement leadership",
    what: "Explain the change in material cost: cycle on cycle, year on year, quarter on quarter.",
    how: [
      "Cost bridge, impact by category / country / supplier, NMCI breakdown, forecast by quarter.",
      "Drill down to any 5 Key; download any report.",
    ],
  },
  {
    id: "close", n: 5, title: "Lock and close", short: "Lock & close", who: "FP&A",
    what: "Freeze the numbers once they are agreed.",
    how: [
      "Lock stops all changes (it can be unlocked for a correction).",
      "Close freezes the cycle; it becomes the base for the next cycle on cycle.",
    ],
  },
];

export const stepOf = (id: string) => STEPS.find((s) => s.id === id);
export const nextStep = (id: string) => { const i = STEPS.findIndex((s) => s.id === id); return i >= 0 ? STEPS[i + 1] : undefined; };
