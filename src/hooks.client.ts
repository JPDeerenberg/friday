/**
 * Client hooks run before SvelteKit starts the app, which is exactly where demo
 * mode must install its storage isolation: the settings/quests/friends stores
 * read localStorage at import time.
 *
 * The fixture chunk is only imported for `?demo=1` or a tab that already carries
 * the demo flag, so normal visits pay nothing for it.
 */
import { initDemoMode } from "./lib/demo-mode.ts";

export async function init(): Promise<void> {
  if (!initDemoMode()) return;
  const { seedDemoData } = await import("./lib/demo/seed.ts");
  seedDemoData();
}
