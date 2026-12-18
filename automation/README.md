# n8n automation: 1688 link → Etsy-ready product

`n8n-ravidstudio-workflow.json` is an importable n8n workflow. Someone pastes a 1688 link and, in about 1–3 minutes, a new card appears on the **Products** board with:

- the most profitable variant picked (profit × demand ranking)
- supplier, landed cost, profit and margin
- studio photos on the store background (watermarked)
- Etsy title, 13 tags and description

```
Form / Webhook → Config → 1. Research → 2. Pick best variant + photos → 3. Studio photos (one call per photo)
             → 4. Collect → 5. Write listing → 6. Build card → 7. Save to Products board → Result → (Notify team)
```

Each step is a separate call to the RavidStudio API, so no single request hits Vercel's 60-second limit.

## Before you start

The RavidStudio deployment needs these environment variables (see the main README → Deploy):

| Needed for | Variable |
| --- | --- |
| Saving to the board (**required**: the automation runs on a server, so it can only use the shared board) | `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` |
| Variant analysis + listing copy | `GEMINI_API_KEY` |
| Clean studio photos | `PHOTOROOM_API_KEY`. Without it only supplier photos on plain white backgrounds come out clean: the free in-browser cutout can't run inside n8n. |
| Login (recommended) | `APP_PASSWORD` (+ optional `APP_USER`, default `admin`) |

Keys typed into the website's Settings page are stored in that browser only, so n8n can't use them. Put them in the server env.

## Set up (10 minutes)

1. In n8n: **Workflows → Import from file** → choose `n8n-ravidstudio-workflow.json`.
2. Open **Config** and set `baseUrl` to your RavidStudio address, e.g. `https://ravidstudio.vercel.app`. `maxPhotos` (default 3) is how many supplier photos become studio photos; each one is a Photoroom call.
3. Credentials: open any **1.–7.** HTTP node → Credential → **Create new → Basic Auth**, name it `RavidStudio login`, and use the same user and password as the website (`APP_USER` / `APP_PASSWORD`). Pick that credential on all five HTTP nodes. If the site has no password, still create it with any values: the node needs one selected.
4. Click **Test workflow**, open the form, and paste a 1688 link. Check that the card shows up on `/products`.
5. Optional: open **Notify team**, paste a Discord or Slack incoming-webhook URL, and enable the node.
6. Turn the workflow **Active**. The form's **Production URL** is the link to share with the team.

## Other ways to start it

- **Webhook**: `POST https://<your-n8n>/webhook/ravidstudio-1688` with JSON `{"url": "https://detail.1688.com/offer/….html", "notes": "optional"}`. It responds with the result (`message`, `boardUrl`, `warnings`), so it works from Google Sheets (Apps Script), Zapier or a script.
- **Google Sheet of links** (batch): replace the Form node with a *Google Sheets → Get rows* node (filter: empty `status` column). Then add *Google Sheets → Update row* after **Result** to write `boardUrl` back. n8n runs one item per row.

## When it fails

| Message | What to do |
| --- | --- |
| `Research failed: … 1688 blocked the server` | 1688 sometimes shows a verification (CAPTCHA) page to servers. Open the product in a browser and use the **Send to RavidStudio** bookmark on the Research page, or retry later. |
| `Shared Products board is not set up` | Set the Supabase variables above and run `supabase/pipeline.sql`. |
| Photo warning: "cutout looks like a rectangle" | The supplier photo has a busy background. Add or fix `PHOTOROOM_API_KEY`, or redo that photo in Studio with a plain-background shot. |
| `Listing not written: Gemini …` | Gemini is busy or the key is missing. The card is still saved: open it and click "Write listing" later. |

Every product the automation adds is a **draft for review**: check the photos, price and tags on the board before publishing to Etsy.
