import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

// A 401 from the API (sign-in on and the session ended) brings back the sign-in screen (App listens for this event).
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const r = await realFetch(input, init);
  if (r.status === 401) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url, location.href).pathname;
    if (path.startsWith("/api/") && !path.startsWith("/api/auth/")) window.dispatchEvent(new Event("mcb-signed-out"));
  }
  return r;
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
