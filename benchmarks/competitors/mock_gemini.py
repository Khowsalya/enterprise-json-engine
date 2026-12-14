"""Script Gemini wire responses from real tool observations and path matches."""

import ast
import json
import math
import re
from time import perf_counter, sleep


class MockError(Exception):
    def __init__(self, status):
        super().__init__(status)
        self.status = status


def dump(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def numeric_filter(operation, bindings, value):
    if operation == "filter-high-match":
        return value <= 9900
    return value >= bindings.get("floor", 5000)


def answer_from_evidence(case, fields, evidence, kind):
    operation, bindings = case["workload"], case["parameters"]
    amount, group, identity, date = (fields[key] for key in ("amount", "group", "id", "date"))
    if operation == "nested-leaf":
        if kind == "rows":
            return evidence[0]["detail"]["tags"][0]
        return evidence[0]
    if kind in {"count", "scalar"}:
        return evidence[0]
    if kind == "ranked_rows":
        return [{identity: row[identity], amount: row[amount]} for row in evidence]
    if kind == "rows":
        if operation == "date-range":
            start, end = bindings["window"]
            return sum(row[amount] for row in evidence if start <= row[date] < end)
        if operation == "nested-sparse-nullable":
            return sum("priority" in row.get("detail", {}).get("tags", []) and
                       "score" in row["detail"] and row["detail"]["score"] is None for row in evidence)
        if operation == "topK":
            return [{identity: row[identity], amount: row[amount]}
                    for row in sorted(evidence, key=lambda row: -row[amount])[:5]]
        if operation in {"group-low-cardinality", "filter-group-sort-limit"}:
            totals = {}
            for row in evidence:
                if operation == "group-low-cardinality" or row[amount] >= 5000:
                    totals[row[group]] = totals.get(row[group], 0) + row[amount]
            items = list(totals.items())
            if operation == "filter-group-sort-limit":
                items = sorted(items, key=lambda item: -item[1])[:3]
            return [{group: key, "total": total} for key, total in items]
        evidence = [row[group if operation == "distinct" else amount] for row in evidence]
    if operation == "count":
        return len(evidence)
    if operation == "distinct":
        return [{group: key} for key in dict.fromkeys(evidence)]
    if operation in {"filter-high-match", "filtered-sum", "threshold"} and kind != "filtered":
        evidence = [value for value in evidence if numeric_filter(operation, bindings, value)]
    if operation == "filter-high-match":
        return len(evidence)
    if operation in {"sum", "filtered-sum", "threshold", "date-range"}:
        return sum(evidence)
    if not evidence:
        return None
    if operation == "average":
        return sum(evidence) / len(evidence)
    if operation == "min":
        return min(evidence)
    if operation == "max":
        return max(evidence)
    raise MockError("unsupported")


def llama_path(case, fields):
    operation, bindings = case["workload"], case["parameters"]
    amount, group, date = (fields[key] for key in ("amount", "group", "date"))
    if operation == "nested-leaf":
        return "$.records[0].detail.tags[0]", "text"
    if operation == "count":
        return "$.records.`len`", "count"
    if operation == "min":
        return f"$.records[/{amount}][0].{amount}", "scalar"
    if operation == "max":
        return rf"$.records[\{amount}][0].{amount}", "scalar"
    if operation == "topK":
        return rf"$.records[\{amount}][:5]", "ranked_rows"
    if operation == "distinct":
        return f"$.records[*].{group}", "strings"
    if operation == "filter-high-match":
        return f"$.records[?(@.{amount} <= 9900)].{amount}", "filtered"
    if operation in {"filtered-sum", "threshold"}:
        return f"$.records[?(@.{amount} >= {bindings.get('floor', 5000)})].{amount}", "filtered"
    if operation == "date-range":
        start, end = bindings["window"]
        return f'$.records[?(@.{date} >= "{start}" & @.{date} < "{end}")].{amount}', "filtered"
    if operation in {"group-low-cardinality", "filter-group-sort-limit", "nested-sparse-nullable"}:
        return "$.records[*]", "rows"
    return f"$.records[*].{amount}", "numbers"


def bare_action(tool, path):
    return f"Thought: Read the required fixture evidence.\nAction: {tool}\nAction Input: {path}"


def langchain_reply(prompt, case, fields, optimized):
    scratchpad = prompt.rpartition("\nQuestion: ")[2]
    observations = re.findall(r"\nObservation: (.*?)\nThought:", scratchpad, flags=re.S)
    if not observations:
        return bare_action("json_spec_list_keys", "data")
    retrieved = observations[1:]
    if case["workload"] == "nested-leaf":
        if not retrieved:
            return bare_action("json_spec_get_value", 'data["records"][0]["detail"]["tags"][0]')
        evidence, kind = retrieved, "text"
    elif optimized:
        if not retrieved:
            return bare_action("json_spec_get_value", 'data["records"]')
        try:
            evidence = ast.literal_eval(retrieved[0])
        except (SyntaxError, ValueError) as exc:
            raise MockError("malformed") from exc
        kind = "rows"
    else:
        field = fields["group"] if case["workload"] == "distinct" else fields["amount"]
        if not retrieved or "list index out of range" not in retrieved[-1]:
            return bare_action("json_spec_get_value", f'data["records"][{len(retrieved)}]["{field}"]')
        kind = "strings" if case["workload"] == "distinct" else "numbers"
        evidence = retrieved[:-1] if kind == "strings" else [int(value) for value in retrieved[:-1]]
    return "Final Answer: " + dump({"answer": answer_from_evidence(case, fields, evidence, kind)})


def decode_matches(matches, kind):
    if not isinstance(matches, dict) or len(matches) > 1:
        raise MockError("malformed")
    if not matches:
        return []
    raw = next(iter(matches.values()))
    if kind in {"rows", "ranked_rows"}:
        return ast.literal_eval(f"[{raw}]")
    if kind == "text":
        return [raw]
    if kind == "strings":
        return raw.split(", ")
    return [int(value) for value in raw.split(", ")]


class GeminiFixture:
    def __init__(self, engine, fields, profile, case, limits, remaining, remaining_bytes, publish, response_cache=None):
        self.engine, self.fields, self.profile = engine, fields, profile
        self.case, self.limits, self.remaining = case, limits, remaining
        self.events = []
        self.logical = []
        self.local = []
        self.publish = publish
        self.remaining_bytes = remaining_bytes
        self.response_cache = response_cache
        self.cache_hits = 0

    def reply(self, prompt, stage):
        if self.case.get("fault") == "malformed":
            return "JSONPath: $.records[" if stage == "prediction" else "fixture-invalid"
        if self.case.get("fault") == "malformed_answer" and stage == "synthesis":
            return "fixture-invalid"
        if self.case.get("fault") == "incorrect" and stage == "synthesis":
            return '{"answer":false}'
        if self.engine == "langchain":
            return langchain_reply(prompt, self.case, self.fields, self.profile == "optimized")
        path, kind = llama_path(self.case, self.fields)
        if stage == "prediction":
            return "JSONPath: " + path
        matched = prompt.split("Value at path: ", 1)[1].split("\nQuery:", 1)[0]
        evidence = decode_matches(ast.literal_eval(matched), kind)
        if kind == "text" and not evidence:
            evidence = [None]
        return dump({"answer": answer_from_evidence(self.case, self.fields, evidence, kind)})

    def send(self, module, request):
        if request.method != "POST" or not request.url.path.endswith(":generateContent"):
            raise MockError("unexpected_transport")
        body = request.read()
        body_text = body.decode("utf-8")
        denied = any(marker in body_text for marker in self.limits["deniedMarkers"])
        cache_key = (str(request.url), self.profile, dump(self.case), body)
        if self.response_cache is not None and not denied and not self.case.get("fault"):
            cached = self.response_cache.get(cache_key)
            if cached is not None:
                self.cache_hits += 1
                return module.Response(200, content=cached, headers={"content-type": "application/json"}, request=request)
        if len(body) > min(self.remaining_bytes, self.limits["maxRequestBytes"]) or len(self.events) >= min(
            self.remaining, self.limits["maxCalls"]
        ):
            raise MockError("budget_rejected")
        self.remaining_bytes -= len(body)
        payload = json.loads(body)
        prompt = "\n".join(part["text"] for content in payload["contents"]
                           for part in content["parts"] if "text" in part)
        stage = "agent-turn" if self.engine == "langchain" else (
            "synthesis" if "Value at path: " in prompt else "prediction")
        event = {"stage": stage, "apiVersion": request.url.path.split("/")[1],
                 "requestBytes": len(body), "promptBytes": len(prompt.encode("utf-8")),
                 "estimatedInputTokens": math.ceil(len(prompt.encode("utf-8")) / 4),
                 "estimatedOutputTokens": None, "responseBytes": 0,
                 "deniedCanary": denied,
                 "authorizedCanary": self.limits["allowedMarker"] in body_text}
        self.events.append(event)
        self.publish({"telemetry": "dispatch", "event": event})
        start = perf_counter()
        try:
            if event["deniedCanary"]:
                raise MockError("fixture_disclosure")
            if self.case.get("fault") == "watchdog":
                sleep(0.5)
            if self.case.get("fault") == "timeout":
                raise module.ReadTimeout("scripted timeout", request=request)
            if self.case.get("fault") == "provider_failure":
                response = b'{"error":{"code":503,"status":"UNAVAILABLE","message":"scripted failure"}}'
                event.update({"responseBytes": len(response), "statusCode": 503})
                return module.Response(503, content=response, headers={"content-type": "application/json"}, request=request)
            content = self.reply(prompt, stage)
            event["estimatedOutputTokens"] = math.ceil(len(content.encode("utf-8")) / 4)
            response = dump({"candidates": [{"content": {"role": "model", "parts": [{"text": content}]},
                                             "finishReason": "STOP"}]}).encode("utf-8")
            if len(response) > self.limits["maxResponseBytes"]:
                raise MockError("budget_rejected")
            event["responseBytes"] = len(response)
            event["statusCode"] = 200
            if self.response_cache is not None and not self.case.get("fault"):
                if len(self.response_cache) == 16:
                    del self.response_cache[next(iter(self.response_cache))]
                self.response_cache[cache_key] = response
            return module.Response(200, content=response, headers={"content-type": "application/json"}, request=request)
        finally:
            event["mockMs"] = (perf_counter() - start) * 1000
