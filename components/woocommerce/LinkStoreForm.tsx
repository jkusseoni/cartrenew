"use client";

import { useState } from "react";

import { Link } from "@/i18n/routing";

type Props = {
  isSignedIn: boolean;
  /** Prefill when the merchant just tried to register a site that already exists. */
  initialStoreId?: string | null;
};

/**
 * Links a WooCommerce store that was set up earlier (for example before the
 * merchant had an account) to the signed-in account, using the Store ID and
 * API key from the plugin settings.
 */
export default function LinkStoreForm({ isSignedIn, initialStoreId }: Props) {
  const [storeId, setStoreId] = useState(initialStoreId ?? "");
  const [apiKey, setApiKey] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [linkedName, setLinkedName] = useState<string | null>(null);

  if (!isSignedIn) {
    return (
      <div className="rounded-2xl border border-neutral-800 bg-neutral-950/60 p-5 sm:p-6 space-y-3">
        <h2 className="text-sm font-black text-white">Already set up your store?</h2>
        <p className="text-xs text-neutral-400">
          Sign in, then come back here and link it with the Store ID and API key from your plugin
          settings. It will then show on your dashboard.
        </p>
        <Link
          href="/sign-in"
          className="inline-flex rounded-xl border border-neutral-700 bg-neutral-900 px-4 py-2.5 text-xs font-bold text-neutral-200 transition hover:text-white"
        >
          Sign in
        </Link>
      </div>
    );
  }

  if (linkedName !== null) {
    return (
      <div className="rounded-2xl border border-[#00DF89]/30 bg-[#00DF89]/5 p-5 sm:p-6 space-y-3">
        <h2 className="text-sm font-black text-white">Store linked to your account</h2>
        <p className="text-xs text-neutral-300">
          {linkedName ? `${linkedName} now shows on your dashboard.` : "It now shows on your dashboard."}
        </p>
        <Link
          href="/dashboard"
          className="inline-flex rounded-xl bg-neutral-100 px-4 py-2.5 text-xs font-black text-neutral-950 transition hover:bg-white"
        >
          Go to dashboard
        </Link>
      </div>
    );
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await fetch("/api/woocommerce/claim-store", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ store_id: storeId.trim(), api_key: apiKey.trim() }),
      });
      const json = (await res.json().catch(() => null)) as {
        linked?: boolean;
        store_name?: string | null;
        site_url?: string | null;
        error?: string;
      } | null;

      if (!res.ok || !json?.linked) {
        setError(json?.error || "Could not link the store. Try again.");
        return;
      }
      setLinkedName(json.store_name || json.site_url || "");
    } catch {
      setError("Network error. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="rounded-2xl border border-neutral-800 bg-neutral-950/60 p-5 sm:p-6 space-y-4"
    >
      <div>
        <h2 className="text-sm font-black text-white">Already set up your store?</h2>
        <p className="mt-1 text-xs text-neutral-400">
          Link it to your account with the Store ID and API key from{" "}
          <strong className="text-neutral-200">WooCommerce → CartRenew</strong> in WordPress.
        </p>
      </div>

      <label className="block space-y-1.5">
        <span className="text-[11px] font-bold uppercase tracking-wide text-neutral-500">Store ID</span>
        <input
          type="text"
          required
          value={storeId}
          onChange={(e) => setStoreId(e.target.value)}
          placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
          className="w-full rounded-xl border border-neutral-800 bg-neutral-900 px-4 py-3 font-mono text-xs text-white placeholder:text-neutral-600 outline-none focus:border-[#00DF89]/50"
        />
      </label>

      <label className="block space-y-1.5">
        <span className="text-[11px] font-bold uppercase tracking-wide text-neutral-500">API key</span>
        <input
          type="password"
          required
          autoComplete="off"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          className="w-full rounded-xl border border-neutral-800 bg-neutral-900 px-4 py-3 font-mono text-xs text-white placeholder:text-neutral-600 outline-none focus:border-[#00DF89]/50"
        />
      </label>

      {error ? (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
          {error}
        </div>
      ) : null}

      <button
        type="submit"
        disabled={loading}
        className="w-full sm:w-auto rounded-xl border border-neutral-700 bg-neutral-900 px-5 py-3 text-xs font-black text-neutral-200 transition hover:text-white disabled:opacity-60"
      >
        {loading ? "Linking…" : "Link to my account"}
      </button>
    </form>
  );
}
