import type { Filters, Mode } from "./types";

/** What Reports is showing, for the assistant: questions like "why did this go up?" then mean this view.
 *  Set by the Reports page while it is open; null elsewhere. */
export interface ChatView {
  mode: Mode;
  current: string;
  base: string | null;
  period: string;
  quarters: string[];
  filters: Partial<Filters>;
}

let view: ChatView | null = null;
export const setChatView = (v: ChatView | null) => { view = v; };
export const getChatView = () => view;
