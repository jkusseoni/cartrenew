import { auth } from "@clerk/nextjs/server";
import { NextRequest, NextResponse } from "next/server";

import { brand } from "@/lib/brand";
import { legacyCommerceRouteEnabled } from "@/lib/privacy/legacy-commerce";
import { supabaseAdmin } from "@/lib/supabase";
import { apiKeysMatch, decideStoreClaim } from "@/lib/woocommerce/store-owner";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ClaimStoreBody {
  store_id?: string;
  api_key?: string;
}

/**
 * Links an already registered WooCommerce store to the signed-in merchant's
 * account, so it shows on their dashboard. The Store ID and API key from the
 * plugin settings prove the merchant owns the store.
 */
export async function POST(req: NextRequest) {
  if (!legacyCommerceRouteEnabled(brand.isDefault)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  let userId: string | null = null;
  try {
    userId = (await auth()).userId ?? null;
  } catch {
    userId = null;
  }
  if (!userId) {
    return NextResponse.json({ error: "Sign in to link your store." }, { status: 401 });
  }

  let body: ClaimStoreBody;
  try {
    body = (await req.json()) as ClaimStoreBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const storeId = typeof body.store_id === "string" ? body.store_id.trim() : "";
  const apiKey = typeof body.api_key === "string" ? body.api_key.trim() : "";
  if (!UUID_RE.test(storeId) || !apiKey) {
    return NextResponse.json(
      { error: "Enter the Store ID and API key from your plugin settings." },
      { status: 400 }
    );
  }

  const { data: store, error: lookupError } = await supabaseAdmin
    .from("stores")
    .select("id, api_key, clerk_user_id, platform, store_name, site_url")
    .eq("id", storeId)
    .eq("platform", "woocommerce")
    .maybeSingle();

  if (lookupError) {
    console.error("[claim-store] lookup failed", lookupError);
    return NextResponse.json({ error: "Could not check that store. Try again." }, { status: 500 });
  }

  const decision = decideStoreClaim({
    currentOwner: store?.clerk_user_id ?? null,
    userId,
    apiKeyMatches: Boolean(store) && apiKeysMatch(store?.api_key, apiKey),
  });

  if (!decision.ok) {
    if (decision.reason === "owned_by_other_account") {
      return NextResponse.json(
        {
          error:
            "This store is already linked to another CartRenew account. Sign in with that account, or contact support.",
        },
        { status: 409 }
      );
    }
    // Same answer for an unknown store and a wrong key.
    return NextResponse.json(
      { error: "That Store ID and API key don't match. Copy both from the plugin settings." },
      { status: 403 }
    );
  }

  if (!decision.alreadyLinked) {
    // Only take over a placeholder owner, so two people racing can't both win.
    const { data: updated, error: updateError } = await supabaseAdmin
      .from("stores")
      .update({ clerk_user_id: userId })
      .eq("id", storeId)
      .eq("clerk_user_id", store!.clerk_user_id)
      .select("id")
      .maybeSingle();

    if (updateError || !updated?.id) {
      console.error("[claim-store] update failed", updateError);
      return NextResponse.json({ error: "Could not link the store. Try again." }, { status: 500 });
    }
  }

  return NextResponse.json({
    store_id: storeId,
    store_name: store?.store_name ?? null,
    site_url: store?.site_url ?? null,
    linked: true,
    already_linked: decision.alreadyLinked,
  });
}
