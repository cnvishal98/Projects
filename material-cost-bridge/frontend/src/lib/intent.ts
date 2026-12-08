/** A focus handed from one screen to the next (e.g. Home → Buyer input on missing prices). Read once, then cleared. */
export interface InputFocus { exception?: "missing" | "qoq" | "coc"; q?: string }

let input: InputFocus | null = null;
export const focusInput = (f: InputFocus) => { input = f; };
export const takeInputFocus = (): InputFocus | null => { const f = input; input = null; return f; };
