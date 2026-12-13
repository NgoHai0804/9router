import { NextResponse } from "next/server";
import { buildModelsList } from "@/app/api/v1/models/route.js";

export const dynamic = "force-dynamic";

/**
 * GET /api/models/exposed?provider=<providerId>
 *
 * The provider dashboard needs a toggle for every model a client can call.
 * `/v1/models` resolves a provider's catalog from several sources (static
 * registry, per-provider live resolvers, no-auth free providers), so it can
 * expose a model that is missing from the dashboard's own list — leaving the
 * user no way to disable it.
 *
 * This returns exactly the bare model ids `/v1/models` exposes for the given
 * provider id, with the disable blacklist ignored so the dashboard can still
 * render (and restore) disabled rows. Merging these in makes
 * "exposed ⇒ renderable ⇒ disable-able" hold for every provider.
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const provider = (searchParams.get("provider") || "").trim();
  if (!provider) {
    return NextResponse.json({ error: "provider is required" }, { status: 400 });
  }

  try {
    const models = await buildModelsList(["llm"], {
      includeDisabled: true,
      onlyProvider: provider,
    });
    const ids = [];
    for (const model of models) {
      // Strip the provider alias prefix; ids may themselves contain slashes.
      if (!model?.id) continue;
      const slash = model.id.indexOf("/");
      if (slash <= 0) continue;
      const modelId = model.id.slice(slash + 1);
      if (modelId) ids.push(modelId);
    }
    return NextResponse.json({ provider, ids: [...new Set(ids)] });
  } catch (error) {
    console.log("Error building exposed models:", error);
    return NextResponse.json({ error: "Failed to build exposed models" }, { status: 500 });
  }
}
