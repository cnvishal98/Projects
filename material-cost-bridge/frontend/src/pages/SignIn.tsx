import { Loader2, LockKeyhole } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { inputCls } from "../components/plan-ui";
import { Button } from "../components/ui";

/** Sign-in for the hosted app (backend app/auth.py): email and password, checked by Supabase Auth. There are no
 *  sign-ups: the user is added in the Supabase dashboard. */
export default function SignIn({ logo, onSignedIn }: { logo: ReactNode; onSignedIn: (email: string) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    try {
      const r = await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.detail ?? `Sign-in failed (${r.status}).`);
      setPassword("");
      onSignedIn(j.email ?? email);
    } catch (err) {
      setError(err instanceof TypeError ? "The app could not be reached. It may be starting up: try again in a minute." : (err as Error).message);
    } finally { setBusy(false); }
  };

  return (
    <main className="grid min-h-full place-items-center px-4 py-10">
      <form onSubmit={submit} className="card anim-pop w-full max-w-[380px] p-6" aria-labelledby="signin-title">
        <div className="mb-5 flex items-center gap-3">
          {logo}
          <div>
            <h1 id="signin-title" className="text-[17px] font-semibold leading-tight tracking-[-0.01em]">Material Cost Planning</h1>
            <p className="text-[12.5px] text-muted">Sign in to continue</p>
          </div>
        </div>
        <label className="mb-3 block">
          <span className="mb-1 block text-[12.5px] font-medium text-ink-2">Email</span>
          <input type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} className={inputCls} />
        </label>
        <label className="mb-4 block">
          <span className="mb-1 block text-[12.5px] font-medium text-ink-2">Password</span>
          <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} className={inputCls} />
        </label>
        {error && <p role="alert" className="mb-3 rounded-lg bg-adv-soft px-3 py-2 text-[12.5px] text-adv-text">{error}</p>}
        <div className="flex [&>button]:w-full">
          <Button type="submit" variant="primary" disabled={busy}
            icon={busy ? <Loader2 className="size-4 animate-spin" /> : <LockKeyhole className="size-4" />}>{busy ? "Signing in…" : "Sign in"}</Button>
        </div>
        <p className="mt-4 text-[11.5px] leading-snug text-muted">Forgot your password? Ask the person who set up the app to reset it in Supabase.</p>
      </form>
    </main>
  );
}
