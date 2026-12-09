# Putting the app online: Render (the app) + Supabase (the data)

The app runs on Render from the Docker package (`Dockerfile`); its data (loaded files, overrides, audit log)
is kept in a Supabase PostgreSQL database. Every push to `main` redeploys the app on Render by itself.

**Before you start:** the app has a sign-in (one email and password, set up in step 3). Until step 3 is done, anyone
with the link can see and change everything, so only load real data after it.

## 1. Supabase: create the database (about 5 minutes)

1. Go to supabase.com, sign in (GitHub works) and click **New project**.
2. Give it a name, choose a **database password** (keep it somewhere safe) and a region. The project in use is in Singapore (ap-southeast-1), matching `region: singapore`
   in `render.yaml`; keep the two in the same region (Render has no India region).
3. When the project is ready, click **Connect** at the top.
4. Under **Connection string**, pick **Session pooler** (not "Direct connection": Render cannot reach that one).
5. Copy the string. It looks like
   `postgresql://postgres.abcdefgh:[YOUR-PASSWORD]@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`.
   Replace `[YOUR-PASSWORD]` with your database password.

The app creates its own tables on the first start; there is nothing to set up in Supabase.

6. Turn off the **Data API** (Integrations → Data API → Settings → Exposed schemas: untick every schema, Save; the Overview
   then says "No schemas can be queried"). The app talks to the database directly and never uses it, and with Row Level
   Security off, the Data API would let anyone holding the project's public key read and change the tables. Done on the
   project in use (Dec 2026). Supabase Auth (used by the sign-in) is separate and keeps working.

## 2. Render: create the app (about 10 minutes, the first build takes a few minutes)

1. Go to render.com, sign in with GitHub and allow access to the `Projects` repository.
2. Click **New** → **Blueprint**, pick the repository and branch `main`. Render reads `render.yaml`.
3. It asks for **MCB_DATABASE_URL**: paste the Supabase string from step 1. Click **Apply**.
4. When the build is done, Render shows the link (e.g. `https://material-cost-planning.onrender.com`). Open it.

## 3. Sign-in (about 5 minutes)

The app checks the email and password with Supabase Auth and then keeps you signed in for 12 hours with its own cookie
(`backend/app/auth.py`). It is on only when Render has both `SUPABASE_URL` and `SUPABASE_ANON_KEY`; the local app never asks.
Everyone signed in may do everything (roles are not enforced); the audit log shows the signed-in email.

1. Supabase → **Authentication** → **Users** → **Add user** → **Create new user**: your email and a password, tick
   **Auto Confirm User**.
2. Supabase → **Authentication** → **Sign In / Providers**: turn **off** "Allow new users to sign up", so nobody else can
   make an account. (Add more users later the same way as step 1.)
3. Supabase → **Project Settings** → **API Keys**: copy the **publishable** (anon) key.
4. Render → the service → **Environment**: add `SUPABASE_ANON_KEY` with that key and save (Render redeploys).
   `SUPABASE_URL` and `MCB_SESSION_SECRET` come from `render.yaml`; if they are missing, add `SUPABASE_URL`
   (`https://<project-ref>.supabase.co`) and `MCB_SESSION_SECRET` (any long random text). Without
   `MCB_SESSION_SECRET` everyone is signed out whenever the app restarts.
5. Open the app: it shows the sign-in screen.

Forgotten password: Supabase → Authentication → Users → the user → **Send password recovery** or set a new one there.

## What to expect

- **Free Render plan:** the app sleeps after about 15 minutes without visits; the first visit then takes up to a minute.
  It has about 0.5 GB of memory and 0.15 of a CPU: fine for a few thousand keys, far too little for a full 100k-key
  extract (that needs a server with 4 GB or more). The first screen after a wake-up recalculates the figures once.
- **Free Supabase plan:** 500 MB of data; the project pauses after a week without use (restart it from the Supabase page).
- **No demo figures online:** until a cycle on the Data screen has forecast volume and exchange rates, Home, Buyer
  input and Reports say "No data loaded yet".
- **Size:** the free plan (512 MB) handles roughly 5k keys; ~100k keys need several GB (the finished figures alone are
  about 2.2 GB in memory), so the app runs out of memory and restarts.
- **Edit in Excel is hidden** online (it needs the app on your own computer); buyers use Download and Upload overrides.
- **Updates:** each push to `main` redeploys; an open page offers **Refresh** when the new version is live.

## Running the package yourself (optional)

```bash
docker build -t material-cost-planning material-cost-bridge
docker run -p 8000:8000 -e MCB_DATABASE_URL="postgresql://..." material-cost-planning
```

Without `MCB_DATABASE_URL` the data is kept inside the container and lost when it stops.
