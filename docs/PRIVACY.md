# Privacy

Friday is an unofficial Magister client. This page describes what each build stores and what leaves the device, based on the code in this repository. It is not a legal privacy policy; your school, your Magister account and a self-hosted operator may have additional rules.

Friday has no account of its own, no advertising and no analytics SDK. The Android and desktop apps talk to Magister directly. The web build needs the stateless Friday API because browsers cannot call Magister's login flow directly.

## Desktop app

|                              |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stored on the device**     | Magister access, ID and refresh tokens in the OS credential store (Keychain, Credential Manager or Secret Service). Non-secret token metadata in `tokens.json`. Settings in `localStorage`, cached and offline data in IndexedDB, AI chats in IndexedDB, AI notes in `ai_notes.json`, and friends snapshots in `localStorage`. The AI plan is in `ai_schedule.json` in the app's data directory. The AI API key is in the OS credential store; the rest of the AI configuration is in `ai_config.json`. |
| **What leaves the device**   | Requests to Magister (your school data). If AI is enabled: prompts, chat history, tool results and attachment text go directly to the provider you configured. A daily update check goes to `api.github.com`. Opening a link or a release page goes to your browser. No Friday-operated server is involved.                                                                                                                                                                                             |
| **What the Friday API sees** | Nothing. The desktop app does not use the web API.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **What AI providers see**    | The prompt, conversation history and any school data the assistant reads when data access is enabled, plus attachment text you ask it to read. The provider's own privacy terms apply.                                                                                                                                                                                                                                                                                                                  |

## Android app

|                              |                                                                                                                                                                                                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stored on the device**     | The same categories as desktop. Tokens and the AI key live in Keystore-backed storage; metadata, settings, caches and AI chats live in IndexedDB, AI notes in `ai_notes.json`, the AI plan in `ai_schedule.json`, and friends snapshots in `localStorage`.             |
| **What leaves the device**   | Requests to Magister, including background sync while the app is closed. If AI is enabled, the same direct-to-provider requests as desktop. A daily update check goes to `api.github.com`. No Friday-operated server is involved. Notifications are generated locally. |
| **What the Friday API sees** | Nothing. The Android app does not use the web API.                                                                                                                                                                                                                     |
| **What AI providers see**    | The same as desktop: prompts, history, selected school data and attachment text.                                                                                                                                                                                       |
| **System backup**            | Android's system backup can include app data such as cached grades, messages and settings unless the device or the app disables backup. Magister tokens and the AI key are in Keystore-backed storage, not plain files.                                                |

## Web app / PWA

|                              |                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stored in the browser**    | Magister tokens in IndexedDB (`friday-session`). Cached and offline data in `friday-cache` and `friday-offline`. The AI API key in `friday-ai`, AI chats in `friday-ai-chats`, AI notes in `friday-ai-notes`, and the AI plan in its own IndexedDB store. Settings and friends snapshots in `localStorage`. The password is **not** stored.                                                                         |
| **What leaves the device**   | To the Friday API: school, username and password once at login; Bearer tokens on later requests; Magister request paths and response data; the AI provider, base URL, model, API key, prompts, chat history and tool data when AI is used. The API forwards these to Magister and/or the AI provider. A daily update check goes directly to `api.github.com`.                                                       |
| **What the Friday API sees** | The password in memory during the single login call (not logged or stored); Bearer tokens; request paths (which can include Magister person IDs) and response bodies while proxying; AI API keys, prompts and responses while forwarding them. Application logs can contain client IP addresses and request paths; the hosting provider may keep its own access logs. The API has no database and no session store. |
| **What AI providers see**    | Prompts, chat history, selected school data and attachment text forwarded by the API, authenticated with your API key. The provider's own privacy terms apply.                                                                                                                                                                                                                                                      |

Logging in via Magister school SSO keeps the temporary login attempt (verifier, state and nonce) in `sessionStorage` for at most 15 minutes. The helper program only ever sees the login URL, not the PKCE verifier in the browser. During the exchange the Friday API sees the authorization code and PKCE verifier once (not logged or stored), and Magister tokens are never logged.

Browser storage is not encrypted by Friday. Anyone who can access your browser profile or unlocked device may be able to read the tokens and AI key. Use a device you trust, lock it, and log out on shared devices.

## Self-hosted web API

|                               |                                                                                                                                                                                                                                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stored by the service**     | The application code has no database and no session store. The operator and hosting provider may keep access logs containing IP addresses and request paths.                                                                                                                                                  |
| **What the service sees**     | The same as the hosted web API: the password once during login (or the SSO authorization code and PKCE verifier once during the exchange), Bearer tokens, Magister request paths and response data, and AI keys/prompts when AI is used. When deployed behind the supplied Caddy proxy, TLS terminates there. |
| **What the operator can see** | Everything the service processes, plus logs and server configuration. A self-hosted operator can also modify the code. Only use an instance whose operator you trust.                                                                                                                                         |
| **What AI providers see**     | The same as the hosted web version: prompts, history, selected data and attachment text sent through the instance.                                                                                                                                                                                            |

## AI data access

AI is opt-in and needs your own API key. The data-access setting is on by default: when AI is enabled, its tools can read your timetable, grades, messages, homework and attachments, and the results needed for an answer are sent to your provider. Sending a message or creating a calendar item requires an explicit confirmation first. AI notes can be written without a separate confirmation when the notes setting allows it. You can turn data access off in Settings.

AI chat history is cleared when you log out. The AI API key stays until you remove it in Settings; on the web, clearing site data also removes it.

## Friends links and QR codes

A friends link contains a small snapshot of your timetable: display name, lesson days/times and subjects, and in newer links optional teacher, room, homework/test labels and notes. It does not contain grades or messages. The snapshot is encoded in the link or QR code itself; it is not uploaded to a Friday server. Anyone who has the link can read that snapshot, so only share it with people you trust. Sharing a new link replaces your previous snapshot for that friend.

## Third parties involved

- **Magister / Iddink** receives your login and school-data requests, directly from the native apps or through the Friday API on the web.
- **Your AI provider** receives the prompts and data you choose to send when AI is enabled.
- **GitHub** serves releases and answers the update check; GitHub Pages hosts the web app. GitHub may log IP addresses.
- **The hosting provider** of the hosted web API (Render) processes network traffic and may keep access logs.
- **A self-hosted operator** sees what their own server sees, as described above.

Friday's own code contains no advertising or analytics SDK. Links to external sites open in your browser under those sites' policies.

## Clearing your data

- **Log out** in the app: clears the Magister session, offline cache and AI chat history. On the web it also clears the browser session store.
- **Remove the AI key** in Settings if you no longer want AI requests to be possible.
- **Clear site data** in your browser to remove all web storage, including tokens, caches and friends snapshots.
- **Clear app storage** on Android or remove the app to delete its local data. Tokens in the Keystore-backed store are removed with the app's data.
- **Desktop:** log out and remove the app's data directory if you want to delete local caches and configuration.

The Friday API does not store your school data in a database; application logs and self-hosted logs follow the retention policy described above.

## Reporting a privacy or security issue

Read [SECURITY.md](../SECURITY.md) for the private reporting channels. Do not put personal data, passwords or tokens in a public issue.
