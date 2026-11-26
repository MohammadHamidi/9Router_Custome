import { handleChat } from "@/sse/handlers/chat.js";
import { initTranslators } from "open-sse/translator/index.js";

export const dynamic = "force-dynamic";

let initialized = false;

async function ensureInitialized() {
  if (!initialized) {
    await initTranslators();
    initialized = true;
  }
}

/**
 * Chat completions for the dashboard's own Chat page.
 *
 * Same engine as /v1/chat/completions (routing, combos, fallback, queue, translation), but reached
 * with the dashboard login instead of an API key. The dashboard guard denies every /api/* path that
 * is not on its public list, so this route is only reachable by an authenticated dashboard user
 * (or a local CLI token). The trust flag is passed in code and never read from the request.
 */
export async function POST(request) {
  await ensureInitialized();
  return handleChat(request, null, { trustedDashboardSession: true });
}
