# Native Pi local gateway policy

Pi can inherit the active native provider/model from its own profile. For automatic selection of that route, an operator may additionally configure an exact local gateway policy. The raw Pi route must be explicitly configured; ACP sessions retain their own transport and are not silently switched.

## Operator setup

Create a metadata-only JSON file owned by the Swarm service identity, not writable by group or other users, and set the service environment variable `SWARM_LOCAL_NATIVE_GATEWAY_POLICY` to its absolute path. Use the actual mounted gateway configuration and verified backend addresses. For example:

```json
{
  "gateway": "http://127.0.0.1:8000/v1",
  "provider": "litellm-local",
  "model": "local-orchestration",
  "mounted_config": "/absolute/path/to/litellm-config.local.yaml",
  "backends": [
    {
      "model": "custom_openai/local-model",
      "api_base": "http://127.0.0.1:18088/v1"
    }
  ]
}
```

Configure the Pi seat's `model_source` as `provider_default` and its `acp_mode` as `raw` only when that transport is the intended route. The provider and model must match the user's native Pi settings and model list. Each backend must be an explicitly listed HTTP loopback endpoint. Add every actual backend to the policy; a different endpoint or model requires an updated operator policy.

On dispatch, Swarm checks the native profile, exact model catalogue pin, mounted model and router configuration, active gateway model roster and current router settings. It reads the gateway metadata directly from loopback, with no proxies or redirects. This proof is uncached and repeated before every inherited native invocation. It refuses a changed route, nonlocal backend, wildcard/default fallback, alias or routing group affecting the model, proxy/xAI override, and missing metadata. The check does not perform inference.

The gateway is an operator-managed trust boundary. Route changes made after the metadata check are not atomically bound to the subsequent native inference request; keep the gateway's configuration under trusted operator control. The policy does not authorize hosted aliases or arbitrary native providers.

To remove automatic eligibility, unset `SWARM_LOCAL_NATIVE_GATEWAY_POLICY`. The saved native provider/model preference is retained, and an explicitly selected model can still use its configured transport subject to routing checks.
