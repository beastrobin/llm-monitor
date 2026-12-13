"""Telemetry collector for Project Maya's Inkling-2-Mini engine.

Maya's /metrics is Strata-shaped JSON, but its model version, runtime state,
slot table, and gateway model alias need Maya-specific handling.  Keep the
shared counter/rate presentation from StrataEndpoint and translate only those
wire details that differ.
"""

import time

from .llama import _get_json, _ratio
from .strata import StrataEndpoint, _live_ctx_ratio


class MayaEndpoint(StrataEndpoint):
    """Read Maya directly or through the local 8085 gateway."""

    def __init__(self, spec, *args, **kwargs):
        spec = dict(spec)
        # The Engine Control gateway is fixed at 8085; there is no Strata app
        # instance record to follow when that port changes its upstream.
        spec["discover"] = False
        super().__init__(spec, *args, **kwargs)
        self._maya_engine = {}
        self._maya_live = {}
        self._maya_version = ""
        self._slot_samples = {}

    def list_models(self):
        """Resolve the gateway's local-model alias to Maya's real model id."""
        now = time.time()
        fetched, cached = self._models_cache
        if now - fetched < self.PROPS_TTL:
            return cached
        payload = _get_json(self._url("/v1/models"), self.api_key)
        rows = [row for row in (payload.get("data") or []) if isinstance(row, dict)]
        gateway = payload.get("gateway")
        gateway = gateway if isinstance(gateway, dict) else {}
        real = gateway.get("realModel")
        real = real.strip() if isinstance(real, str) else ""
        statusless = all(not isinstance(row.get("status"), dict) for row in rows)
        models = []
        for row in rows:
            ident = row.get("id")
            status = row.get("status") or {}
            if status.get("value") == "loaded":
                models.append({"id": ident, "loaded": True,
                               "args": status.get("args") or []})
            elif statusless and real and len(rows) == 1:
                models.append({"id": real, "alias": ident, "loaded": True, "args": []})
            else:
                models.append({"id": ident, "loaded": False, "args": []})
        self._models_cache = (now, models)
        return models

    def probe(self):
        # Maya exposes one installed model as a non-router.  Treat that fixed
        # model as a one-entry catalog so the monitor can retain its real id.
        result = super().probe()
        result["mode"] = "router"
        return result

    def _series(self, payload):
        self._maya_engine = payload.get("engine") or {}
        self._maya_live = payload.get("live") or {}
        self._maya_version = str(self._maya_engine.get("maya_version") or "")
        # Strata names these gauges running/waiting; Maya calls them active/queued.
        normalized = dict(payload)
        normalized["live"] = dict(self._maya_live,
                                  running=self._maya_live.get("active"),
                                  waiting=self._maya_live.get("queued"))
        return super()._series(normalized)

    def _slots(self, payload):
        """Translate Maya's llama-shaped /slots rows into the panel's slot shape."""
        try:
            rows = _get_json(self._url("/slots"), self.api_key)
        except Exception:  # the model card can still show aggregate telemetry
            return []
        rows = rows if isinstance(rows, list) else []
        live = payload.get("live") or {}
        ctx = (payload.get("engine") or {}).get("max_context")
        slots = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            sid = row.get("id")
            busy = bool(row.get("is_processing"))
            prompt = row.get("n_prompt_tokens") or 0
            next_tokens = row.get("next_token") or []
            decoded = next_tokens[0].get("n_decoded") if next_tokens else None
            task_id = row.get("id_task")
            processed = row.get("n_prompt_tokens_processed")
            previous = self._slot_samples.get(sid)
            tok_s = prefill_tok_s = None
            if busy and previous and previous.get("busy") and previous.get("task_id") == task_id:
                elapsed = time.time() - previous["at"]
                if elapsed > 0:
                    old_decoded = previous.get("decoded")
                    if isinstance(decoded, (int, float)) and isinstance(old_decoded, (int, float)) and decoded > old_decoded:
                        tok_s = (decoded - old_decoded) / elapsed
                    old_processed = previous.get("processed")
                    if isinstance(processed, (int, float)) and isinstance(old_processed, (int, float)) and processed > old_processed:
                        prefill_tok_s = (processed - old_processed) / elapsed
            self._slot_samples[sid] = {"task_id": task_id, "decoded": decoded,
                                       "processed": processed, "at": time.time(), "busy": busy}
            used = row.get("ctx_used")
            if used is None and busy:
                used = prompt + (decoded or 0)
            state = row.get("state")
            if not state and busy:
                state = live.get("state")
            slots.append({
                "id": sid,
                "n_ctx": row.get("n_ctx") or ctx,
                "is_processing": busy,
                "n_prompt_tokens": prompt or None,
                "n_prompt_tokens_processed": processed,
                "n_prompt_tokens_cache": row.get("n_prompt_tokens_cache"),
                "n_decoded": decoded,
                "ctx_used": used,
                "ctx_ratio": _ratio(used, row.get("n_ctx") or ctx),
                "state": state,
                "tok_s": tok_s,
                "elapsed_s": row.get("elapsed_s"),
                "prefill_tok_s": prefill_tok_s,
                "kv_hit": _ratio(row.get("n_prompt_tokens_cache"),
                                  (row.get("n_prompt_tokens_cache") or 0) + (processed or 0)),
                "spec_types": None,
            })
        return slots

    def _model_detail(self, model_id, params, now, preset_args=None):
        detail = super()._model_detail(model_id, params, now, preset_args)
        engine = self._maya_engine
        live = self._maya_live
        props = self._cached_props(params, now) or {}
        detail["n_ctx"] = engine.get("max_context") or detail.get("n_ctx")
        detail["total_slots"] = props.get("total_slots") or engine.get("parallel") or 1
        state = detail.get("live_state") or {}
        state["running"] = live.get("active", 0)
        state["waiting"] = live.get("queued", 0)
        state["parallel"] = engine.get("parallel", detail["total_slots"])
        detail["live_state"] = state
        detail["slots"] = self._slots({"engine": engine, "live": live})
        detail["ctx_ratio_live"] = _live_ctx_ratio(state, detail.get("n_ctx"))
        drafting = str(engine.get("drafting") or "").lower()
        detail["mtp_enabled"] = bool(engine.get("speculation")) or drafting in ("on", "mtp", "dfly2")
        detail["mtp_type"] = ""
        detail["modalities"] = {"vision": True} if engine.get("images") else None
        detail["model_path"] = engine.get("model_label") or detail.get("model_path")
        if detail.get("metrics") is not None:
            detail["metrics"]["requests_processing"] = live.get("active", 0)
            detail["metrics"]["requests_deferred"] = live.get("queued", 0)
        return detail

    def poll(self):
        result = super().poll()
        if result.get("up") and self._maya_version:
            result["engine_version"] = "Maya " + self._maya_version
        return result
