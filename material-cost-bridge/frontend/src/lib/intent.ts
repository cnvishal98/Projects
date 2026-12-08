import type { ExKind } from "./exceptions";

/** A focus handed from one screen to the next (e.g. Home → Check on one material). Read once, then cleared. */
export interface ReviewFocus { kind?: ExKind; material?: string }

let review: ReviewFocus | null = null;
export const focusReview = (f: ReviewFocus) => { review = f; };
export const takeReviewFocus = (): ReviewFocus | null => { const f = review; review = null; return f; };
