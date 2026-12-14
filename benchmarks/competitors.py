"""Network-isolated JSON-lines worker for the installed benchmark competitors."""

import argparse
import hashlib
import importlib
import json
import os
import platform
import sys
from importlib.metadata import PackageNotFoundError, version
from time import perf_counter, process_time
from types import SimpleNamespace
from unittest.mock import patch

from competitors.mock_gemini import GeminiFixture, MockError, decode_matches, dump, llama_path


PINNED = {
    "langchain": ("langchain-community", "langchain-classic", "langchain-core", "langchain-google-genai", "google-genai"),
    "llamaindex": ("llama-index-core", "llama-index-llms-google-genai", "jsonpath-ng", "google-genai"),
}


def prohibit_network(event, args):
    if event == "socket.connect" and sys.platform == "win32":
        caller = sys._getframe(1)
        # asyncio uses a private socketpair to wake the Windows event loop.
        if (caller.f_globals.get("__name__") == "socket" and caller.f_code.co_name == "_fallback_socketpair"
                and isinstance(args[1], tuple) and args[1][0] in {"127.0.0.1", "::1"}):
            return
    if event in {"socket.connect", "socket.getaddrinfo", "socket.gethostbyname", "socket.sendto"}:
        raise MockError("network_blocked")


def memory():
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        class Counters(ctypes.Structure):
            _fields_ = [("length", wintypes.DWORD), ("faults", wintypes.DWORD)] + [
                (name, ctypes.c_size_t) for name in ("peak", "current", "peak_paged", "paged",
                                                     "peak_nonpaged", "nonpaged", "pagefile", "peak_pagefile")]

        get_info = ctypes.windll.psapi.GetProcessMemoryInfo
        get_info.argtypes = (wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD)
        counters = Counters(length=ctypes.sizeof(Counters))
        if get_info(wintypes.HANDLE(-1), ctypes.byref(counters), counters.length):
            return {"rssBytes": counters.current, "peakRssBytes": counters.peak}
    else:
        import resource

        scale = 1 if sys.platform == "darwin" else 1024
        return {"rssBytes": None, "peakRssBytes": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * scale}
    return {"rssBytes": None, "peakRssBytes": None}


def classify(exc):
    if isinstance(exc, MockError):
        return exc.status
    if isinstance(exc, TimeoutError) or type(exc).__name__ in {"ReadTimeout", "ConnectTimeout", "WriteTimeout", "PoolTimeout"}:
        return "timeout"
    if type(exc).__name__ in {"ClientError", "ServerError", "APIError", "GoogleRateLimitError"}:
        return "provider_failure"
    if isinstance(exc, (ValueError, SyntaxError)) or type(exc).__name__ == "OutputParserException":
        return "malformed"
    if exc.__cause__ is not None:
        return classify(exc.__cause__)
    return "execution_failure"


def emit(message):
    print(dump(message), flush=True)


def failure_phase(exc, fixture):
    cause = exc
    for _ in range(8):
        if cause is None:
            break
        if type(cause).__name__ == "OutputParserException":
            return "react-parse"
        if type(cause).__name__ in {"JsonPathParserError", "JsonPathLexerError"}:
            return "jsonpath-parse"
        cause = cause.__cause__ or cause.__context__
    if fixture.local and fixture.local[-1].get("completed") is False:
        return fixture.local[-1]["stage"]
    if fixture.logical and fixture.logical[-1].get("completed") is False:
        return fixture.logical[-1]["stage"]
    return None


class Worker:
    def __init__(self, engine, broker_model):
        self.engine = engine
        self.broker_model = broker_model
        self.stage = "setup"
        self.transport = importlib.import_module("httpx2" if engine == "langchain" else "httpx")
        self.engines = {}
        self.fixture = None

    def send(self, _client, request, **_kwargs):
        if self.broker_model:
            turn = len(self.fixture.logical) + 1 if self.fixture is not None else 0
            emit({"telemetry": "broker", "event": {"stage": self.stage, "turn": turn, "url": str(request.url),
                                                  "method": request.method, "body": request.read().decode("utf-8")}})
            reply = json.loads(sys.stdin.readline())
            if "error" in reply:
                raise MockError(reply["error"])
            return self.transport.Response(reply["httpStatus"], content=reply["body"].encode("utf-8"),
                                           headers={"content-type": "application/json"}, request=request)
        if self.fixture is None:
            raise MockError("unexpected_transport")
        return self.fixture.send(self.transport, request)

    def plan(self, callback, stage):
        start = perf_counter()
        self.stage = stage
        emit({"telemetry": "logical", "event": {"stage": stage}})
        completed = False
        try:
            result = callback()
            completed = True
            return result
        finally:
            self.stage = "setup"
            event = {"stage": stage, "elapsedMs": (perf_counter() - start) * 1000}
            if self.broker_model:
                event["completed"] = completed
            self.fixture.logical.append(event)

    def local(self, callback, stage, tool_path=None):
        start = perf_counter()
        completed = False
        result = None
        try:
            result = callback()
            completed = True
            return result
        finally:
            event = {"stage": stage, "elapsedMs": (perf_counter() - start) * 1000}
            if self.broker_model:
                event["completed"] = completed
                if tool_path is not None:
                    event["toolPath"] = tool_path[:512] if len(tool_path) <= 512 else None
                    event["toolResult"] = (
                        "reported-error" if isinstance(result, str) and
                        result.startswith(("KeyError(", "IndexError(", "TypeError(", "ValueError("))
                        else "returned" if completed else "failed"
                    )
                if stage == "jsonpath-find" and isinstance(result, dict):
                    event["resultKeys"] = len(result)
            self.fixture.local.append(event)

    def langchain(self, profile):
        from langchain_community.agent_toolkits import JsonToolkit, create_json_agent
        from langchain_community.agent_toolkits.json.prompt import JSON_PREFIX
        from langchain_community.tools.json.tool import JsonSpec
        from langchain_core.caches import InMemoryCache
        from langchain_google_genai import ChatGoogleGenerativeAI

        worker = self

        class Model(ChatGoogleGenerativeAI):
            def _generate(self, *args, **kwargs):
                generate = super()._generate
                return worker.plan(lambda: generate(*args, **kwargs), "agent-turn")

        class TimedSpec(JsonSpec):
            def keys(self, path):
                keys = super().keys
                return worker.local(lambda: keys(path), "list-keys", path)

            def value(self, path):
                value = super().value
                return worker.local(lambda: value(path), "get-value", path)

        kwargs = {"max_value_length": 64 * 1024} if profile == "optimized" else {}
        toolkit = JsonToolkit(spec=TimedSpec(dict_=self.snapshot, **kwargs))
        cache = InMemoryCache(maxsize=16) if self.cache_mode == "langchain-llm" else False
        provider = Model(model=self.broker_model or "gemini-offline-fixture", api_key="offline-placeholder", vertexai=False, api_version="v1beta",
                         temperature=0, timeout=15, max_retries=0, max_output_tokens=1024, cache=cache)
        metadata = dump(self.descriptions).replace("{", "{{").replace("}", "}}")
        executor = create_json_agent(
            provider, toolkit, prefix=JSON_PREFIX + "\nBusiness field descriptions: " + metadata,
            agent_executor_kwargs={"max_iterations": 15, "max_execution_time": self.limits["timeoutMs"] / 1000},
        )
        return lambda question: executor.invoke({"input": question})["output"]

    def llamaindex(self, profile):
        from llama_index.core.indices.struct_store import JSONQueryEngine
        from llama_index.core.indices.struct_store.json_query import default_output_processor
        from llama_index.core.prompts import PromptTemplate
        from llama_index.llms.google_genai import GoogleGenAI

        worker = self

        class Model(GoogleGenAI):
            def predict(self, prompt, **kwargs):
                predict = super().predict
                stage = "synthesis" if "json_path_value" in kwargs else "prediction"
                return worker.plan(lambda: predict(prompt, **kwargs), stage)

        def processor(output, snapshot):
            return self.local(lambda: default_output_processor(output, snapshot), "jsonpath-find")

        synthesis = PromptTemplate(
            "Use the matched JSON values to answer the question. Return exactly one JSON object with an answer key.\n"
            "JSON Schema: {json_schema}\nJSON Path: {json_path}\nValue at path: {json_path_value}\n"
            "Query: {query_str}\nResponse: "
        )
        provider = Model(model=self.broker_model or "gemini-offline-fixture", api_key="offline-placeholder", temperature=0,
                         context_window=200_000, max_tokens=1024, max_retries=0,
                         http_options={"api_version": "v1beta", "timeout": 15000,
                                                                       "retry_options": {"attempts": 1}})
        engine = JSONQueryEngine(json_value=self.snapshot, json_schema=self.schema, llm=provider,
                                 output_processor=processor, synthesize_response=profile == "native",
                                 response_synthesis_prompt=synthesis)
        return lambda question: str(engine.query(question))

    def initialize(self, message):
        start = perf_counter()
        self.cache_mode = message.get("cacheMode", "off")
        expected_mode = "langchain-llm" if self.engine == "langchain" else "host-http"
        if self.cache_mode != "off" and (self.broker_model or self.cache_mode != expected_mode):
            raise MockError("unsupported")
        self.response_cache = {} if self.cache_mode == "host-http" else None
        encoded = message["snapshot"].encode("utf-8")
        if hashlib.sha256(encoded).hexdigest() != message["snapshotHash"]:
            raise MockError("fixture_mismatch")
        if len(encoded) > message["limits"]["maxSnapshotBytes"]:
            raise MockError("budget_preflight")
        self.engines.clear()
        self.snapshot = {"records": json.loads(encoded)}
        self.schema = {"type": "object", "properties": {"records": message["schema"]}}
        self.fields, self.descriptions, self.limits = (message[key] for key in ("fields", "descriptions", "limits"))
        for path, description in self.descriptions.items():
            message["schema"]["items"]["properties"][path.rsplit(".", 1)[1]]["description"] = description
        loaded_ms = (perf_counter() - start) * 1000
        build = self.langchain if self.engine == "langchain" else self.llamaindex
        setup = {}
        for profile in message["profiles"]:
            start = perf_counter()
            self.engines[profile] = build(profile)
            setup[profile] = (perf_counter() - start) * 1000
        return {"status": "ready", "snapshotHash": message["snapshotHash"], "loadMs": loaded_ms,
                "initializationMs": setup, "memory": memory()}

    def probe(self, message):
        from jsonpath_ng.ext import parse
        from llama_index.core.indices.struct_store.json_query import default_output_processor

        observations = {}
        for case in message["cases"]:
            path, kind = llama_path(case, self.fields)
            try:
                raw = parse(path).find(self.snapshot)
                stock = decode_matches(default_output_processor(path, self.snapshot), kind)
                observations[case["workload"]] = {
                    "accepted": True, "matches": len(raw), "stockItems": len(stock), "shapePreserved": len(raw) == len(stock)
                }
            except (ValueError, TypeError, SyntaxError):
                observations[case["workload"]] = {"accepted": False}
        return {"status": "ready", "observations": observations}

    def query(self, message):
        case, profile = message["case"], message["profile"]
        if self.broker_model:
            if profile != "native":
                raise MockError("unsupported")
            fixture = SimpleNamespace(events=[], logical=[], local=[])
        else:
            fixture = GeminiFixture(self.engine, self.fields, profile, case, self.limits, message["remaining"],
                                    message["remainingBytes"], emit, self.response_cache)
        self.fixture = fixture
        start, cpu_start = perf_counter(), process_time()
        try:
            answer = self.engines[profile](message["prompt"])
            if self.engine == "llamaindex" and profile == "optimized":
                _, kind = llama_path(case, self.fields)
                evidence = decode_matches(json.loads(answer), kind)
                if len(evidence) != 1:
                    raise MockError("malformed")
                answer = dump({"answer": evidence[0]})
            result = {"status": "answered", "answer": answer}
        except Exception as exc:
            result = {"status": classify(exc), "errorType": type(exc).__name__}
            if self.broker_model:
                result["failurePhase"] = failure_phase(exc, fixture)
        finally:
            self.fixture = None
        return {**result, "elapsedMs": (perf_counter() - start) * 1000, "cpuMs": (process_time() - cpu_start) * 1000,
                **({"httpCacheHits": fixture.cache_hits} if self.response_cache is not None else {}),
                "attempts": fixture.events, "logicalCalls": fixture.logical, "localStages": fixture.local,
                "memory": memory()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", choices=PINNED, required=True)
    parser.add_argument("--broker-model")
    args = parser.parse_args()
    if os.environ.get("EJE_RUN_COMPETITORS_OFFLINE") != "1":
        print(dump({"status": "skipped", "reason": "offline competitor worker requires explicit opt-in"}))
        return
    sys.addaudithook(prohibit_network)
    start = perf_counter()
    try:
        versions = {package: version(package) for package in PINNED[args.engine]}
        if args.engine == "langchain":
            from langchain_community.agent_toolkits import JsonToolkit, create_json_agent
            from langchain_google_genai import ChatGoogleGenerativeAI
        else:
            from jsonpath_ng.ext import parse
            from llama_index.core.indices.struct_store import JSONQueryEngine
            from llama_index.llms.google_genai import GoogleGenAI
        worker = Worker(args.engine, args.broker_model)
    except (ImportError, PackageNotFoundError) as exc:
        print(dump({"status": "dependency_unavailable", "missing": getattr(exc, "name", None)}))
        return
    emit({"status": "ready", "python": platform.python_version(), "architecture": platform.machine() or ("64-bit" if sys.maxsize > 2**32 else "32-bit"),
                "versions": versions, "httpTransport": worker.transport.__name__,
                "importMs": (perf_counter() - start) * 1000, "idleMemory": memory()})
    commands = {"initialize": worker.initialize, "probe": worker.probe, "query": worker.query}
    with patch.object(worker.transport.Client, "send", lambda client, request, **kwargs: worker.send(client, request, **kwargs)):
        for line in sys.stdin:
            try:
                message = json.loads(line)
                response = commands[message["command"]](message)
            except Exception as exc:
                response = {"status": classify(exc), "errorType": type(exc).__name__}
            emit(response)


if __name__ == "__main__":
    main()
