# RavidStudio

Internal tool for our Etsy shop: paste a 1688 product → rank every variant by real profit and US demand → check the market → write the Etsy listing → make store photos → track each product to launch.

| Page | What it does |
|---|---|
| **Products** | Board of every product we're selling: Researched → Photos done → Listing written → Live on Etsy, with numbers, listing text and photos together |
| **Product Research** | 1688 link (or the import bookmark) → variants ranked by profit; market check (Etsy, eBay, Google trends); Etsy title, 13 tags and description |
| **Photo Studio** | Supplier photos → our store background with shadow and lighting |
| **Settings & APIs** | Per-browser keys and a **Test connections** button |

## Deploy (Vercel)

1. Import this repo in Vercel (framework: Next.js). Use a US region (e.g. `iad1`) so Gemini works.
2. **Project → Settings → Environment Variables**: add the values from [`.env.example`](.env.example). At minimum set
   `APP_PASSWORD` (turns on the login for the whole site and its APIs) and the API keys you have.
3. Redeploy. Open the site, log in, go to **Settings & APIs → Test connections**. Keys set on the server show as
   "using the server's key", so staff don't paste anything.

### Shared Products board (recommended for more than one person)

Without a database, each browser keeps its own Products board. To share one board:

1. Create a free project at [supabase.com](https://supabase.com).
2. In Supabase **SQL Editor**, run [`supabase/pipeline.sql`](supabase/pipeline.sql) once.
3. From **Project Settings → API**, add `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` and
   `SUPABASE_SERVICE_ROLE_KEY` to Vercel, then redeploy. Photos are stored in a private bucket the app creates.
4. Products saved earlier in a browser show a **Move to shared board** button on the Products page.

Keep `APP_PASSWORD` set when the database is connected: the server key gives full access to it.

## When 1688 blocks a link

1688 sometimes shows the server a CAPTCHA. Use the **Send to RavidStudio** bookmark (Research page →
"1688 import button"): drag it to the bookmarks bar once, then click it on any 1688 product page. It sends the page
from your own browser, including the real price of each variant.

## Automation (n8n)

Paste a 1688 link into an n8n form and get a finished card on the Products board (best variant, profit, studio photos, Etsy listing).
Import [`automation/n8n-ravidstudio-workflow.json`](automation/n8n-ravidstudio-workflow.json); setup steps are in [automation/README.md](automation/README.md).

## Develop

```bash
cp .env.example .env.local   # fill in what you have
npm install
npm run dev                  # http://localhost:3000
```

`npm run build` must pass before pushing.
