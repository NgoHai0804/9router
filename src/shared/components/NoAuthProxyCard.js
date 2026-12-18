"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import Card from "./Card";
import Select from "./Select";
import Badge from "./Badge";

const NONE_PROXY_POOL_VALUE = "__none__";
const RELAY_POOL_TYPES = new Set(["vercel", "cloudflare", "deno", "netlify"]);
const STRATEGIES = [
  { value: "none", label: "None (single pool)" },
  { value: "round-robin", label: "Round-robin" },
  { value: "random", label: "Random" },
];

export default function NoAuthProxyCard({ providerId }) {
  const [proxyPools, setProxyPools] = useState([]);
  const [proxyPoolId, setProxyPoolId] = useState(NONE_PROXY_POOL_VALUE);
  const [rotateStrategy, setRotateStrategy] = useState("none");
  const [proxyError, setProxyError] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);

  const requiresTunnelProxy = providerId === "opencode";
  const usablePools = useMemo(
    () => (requiresTunnelProxy
      ? proxyPools.filter((pool) => !RELAY_POOL_TYPES.has(pool.type))
      : proxyPools),
    [proxyPools, requiresTunnelProxy]
  );
  const poolOptions = useMemo(
    () => proxyPools.map((pool) => ({
      value: pool.id,
      label: requiresTunnelProxy && RELAY_POOL_TYPES.has(pool.type)
        ? `${pool.name} (relay — not usable for OpenCode)`
        : pool.name,
    })),
    [proxyPools, requiresTunnelProxy]
  );
  const selectedPoolIsRelay = useMemo(
    () => requiresTunnelProxy && proxyPoolId !== NONE_PROXY_POOL_VALUE
      && proxyPools.some((pool) => pool.id === proxyPoolId && RELAY_POOL_TYPES.has(pool.type)),
    [proxyPools, proxyPoolId, requiresTunnelProxy]
  );

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch("/api/proxy-pools?isActive=true", { cache: "no-store" }).then((r) => r.ok ? r.json() : { proxyPools: [] }),
      fetch("/api/settings", { cache: "no-store" }).then((r) => r.ok ? r.json() : {}),
    ]).then(([poolData, settingsData]) => {
      if (cancelled) return;
      setProxyPools(poolData.proxyPools || []);
      const override = (settingsData.providerStrategies || {})[providerId] || {};
      setProxyPoolId(override.proxyPoolId || NONE_PROXY_POOL_VALUE);
      setRotateStrategy(override.rotateStrategy || "none");
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [providerId]);

  const save = useCallback(async (poolId, strategy) => {
    setProxyError("");
    setSaving(true);
    try {
      const res = await fetch("/api/settings", { cache: "no-store" });
      const data = res.ok ? await res.json() : {};
      const current = data.providerStrategies || {};
      const override = { ...(current[providerId] || {}) };
      // Drop the retired per-provider custom proxy list when present.
      delete override.proxyUrls;
      delete override.proxyNoProxy;
      if (poolId === NONE_PROXY_POOL_VALUE) delete override.proxyPoolId;
      else override.proxyPoolId = poolId;
      if (strategy === "none") delete override.rotateStrategy;
      else override.rotateStrategy = strategy;
      const updated = { ...current };
      if (Object.keys(override).length === 0) delete updated[providerId];
      else updated[providerId] = override;
      const patchRes = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerStrategies: updated }),
      });
      if (!patchRes.ok) throw new Error(`HTTP ${patchRes.status}`);
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 1500);
    } catch (e) {
      console.log("Save proxy config error:", e);
      setProxyError("Failed to save proxy configuration");
    } finally {
      setSaving(false);
    }
  }, [providerId]);

  const handlePoolChange = (newPoolId) => {
    setProxyPoolId(newPoolId);
    save(newPoolId, rotateStrategy);
  };

  const handleStrategyChange = (newStrategy) => {
    setRotateStrategy(newStrategy);
    save(proxyPoolId, newStrategy);
  };

  const canRotate = usablePools.length >= 2;
  const isRotation = rotateStrategy !== "none";

  return (
    <Card>
      <div className="flex items-center gap-3 mb-4">
        <div className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-green-500/10 text-green-500">
          <span className="material-symbols-outlined text-[20px]">lock_open</span>
        </div>
        <div className="flex-1">
          <p className="text-sm font-medium">No authentication required</p>
          <p className="text-xs text-text-muted">This provider is ready to use. Optionally route requests through a proxy pool to bypass IP-based limits.</p>
        </div>
        {savedFlash && <Badge variant="success" size="sm">Saved</Badge>}
      </div>

      <Select
        label="Proxy Pool"
        value={proxyPoolId}
        onChange={(e) => handlePoolChange(e.target.value)}
        disabled={saving || isRotation}
        options={[
          { value: NONE_PROXY_POOL_VALUE, label: "None (direct)" },
          ...poolOptions,
        ]}
        hint={
          selectedPoolIsRelay
            ? "This relay pool cannot pass OpenCode Free's TLS check — choose an HTTP/SOCKS proxy pool instead."
            : isRotation
              ? "Pool selector is ignored when rotation is active — all active pools are used."
              : requiresTunnelProxy
                ? "Relay pools are marked unavailable for OpenCode Free; use a standard HTTP/SOCKS proxy pool."
                : undefined
        }
      />
      {proxyError && <p className="text-xs text-red-500 mt-2">{proxyError}</p>}

      <div className="flex flex-col gap-2 mt-4">
        <label className="text-sm font-medium text-text-main">Rotation Strategy</label>
        <select
          value={rotateStrategy}
          onChange={(e) => handleStrategyChange(e.target.value)}
          disabled={saving}
          className="py-2 px-3 text-sm text-text-main bg-white dark:bg-white/5 border border-black/10 dark:border-white/10 rounded-md focus:ring-1 focus:ring-primary/30 focus:border-primary/50 focus:outline-none transition-all disabled:opacity-50"
        >
          {STRATEGIES.map((s) => (
            <option key={s.value} value={s.value} disabled={s.value !== "none" && !canRotate}>
              {s.label}
            </option>
          ))}
        </select>
        <p className="text-xs text-text-muted">
          {!canRotate
            ? "Need at least 2 active proxy pools for rotation."
            : isRotation
              ? rotateStrategy === "round-robin"
                ? `Rotating through all ${usablePools.length} active proxies in order. State is in-memory (resets on restart).`
                : `Picking a random proxy from ${usablePools.length} active proxies each request.`
              : "Uses the selected pool above. Set to Round-robin or Random to rotate across all active proxies."}
        </p>
      </div>
    </Card>
  );
}

NoAuthProxyCard.propTypes = {
  providerId: PropTypes.string.isRequired,
};
