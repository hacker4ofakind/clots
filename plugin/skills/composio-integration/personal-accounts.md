# Personal accounts: when the browser is the way, not Composio

Several toolkits connect only a business, Page, bot or work account. They cannot act as a person's own account, so a request like "DM my friend on Instagram" or "message Mum on WhatsApp" is done in **the browser** (the `browser` skill), signed in as the user's personal account, never by connecting the toolkit. Do not offer the toolkit for it, and do not suggest the user convert their account to a business one. Checked against Composio's toolkit pages in December 2026:

| Toolkit | What it connects | For a personal account |
|---|---|---|
| `instagram` | Business or Creator accounts only (Graph API). DMs only reply within 24 hours (7 days with `HUMAN_AGENT`) to someone who wrote first; it cannot start a thread. | Browser |
| `whatsapp` | WhatsApp Business Platform (a WABA and a business phone number). Free text only within 24 hours of the person's last message, otherwise approved templates. | Browser (web.whatsapp.com, linked by a QR code the user scans) |
| `facebook` | Facebook Pages only. Messenger messages go from the Page, as replies to people who wrote to it. No personal profile, no groups. | Browser (facebook.com, messenger.com) |
| `telegram` | A bot made with BotFather. It speaks as the bot, and only to people who messaged the bot first. | Browser (web.telegram.org) |
| `discordbot` | A bot, only in servers it was added to; DMs need the user's own Discord app. `discord` (user sign-in) only reads identity and servers, and sends nothing. | Browser (discord.com) to write as the user |
| `microsoft_teams` | Work or school Microsoft accounts only. | Browser for Teams with a personal Microsoft account |
| `snapchat` | The Marketing API (ads, campaigns) only: no chat or Snaps. | Browser (web.snapchat.com) |

These do act as the user's own account, so the toolkit is fine for them:

- `reddit`: posts, comments and private messages as the connected account.
- `twitter` (X): posts and DMs as the connected account, but it needs the user's own X developer app (Composio no longer provides one), and some endpoints a paid X plan. For a single DM the browser is often less work.
- `linkedin`: posts, articles and comments as the member (or a Page they admin). **No messaging**: a LinkedIn DM is done in the browser.
- `threads`, `tiktok`, `youtube`, `pinterest`: posting and comments as the user's own profile or channel; none of them sends DMs (browser for those). TikTok posts stay private (`SELF_ONLY`) until the app is audited.
- `slack`, `gmail`, `outlook` and the like act as the user in any workspace or mailbox, personal ones included.

When a request is about a toolkit not listed here, read its toolkit page for "Business", "Creator", "Page", "bot" or "work or school" before connecting it.
