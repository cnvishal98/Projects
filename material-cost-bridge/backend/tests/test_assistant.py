"""Assistant: the data tools on the made-up beverages dataset, and the chat loop with a fake AI client (no API calls)."""

import json
from types import SimpleNamespace as NS

import pytest
from fastapi.testclient import TestClient

from app import assistant, service
from app.main import app

c = TestClient(app)
DS = service.load_demo()
FY26 = ["FY26-Q1", "FY26-Q2", "FY26-Q3", "FY26-Q4"]
CTX = {"screen": "Reports", "mode": "coc", "current": "Oct-26", "base": "Aug-26", "period": "FY26", "quarters": FY26}


def test_bridge_matches_reports_and_reconciles():
    t = assistant.Tools(DS, CTX)
    out = t.get_bridge({})
    assert out["current_cycle"] == "Oct-26" and out["base_cycle"] == "Aug-26" and out["quarters"] == FY26
    assert out["actual_quarters"] == ["FY26-Q1", "FY26-Q2", "FY26-Q3"] and out["forecast_quarters"] == ["FY26-Q4"]
    tot = out["totals"]
    ref = DS.agg("coc", "Oct-26", "Aug-26", quarters=FY26)["rows"][0]
    assert tot["change"] == round(ref["cur_spend"] - ref["base_spend"])
    assert tot["drivers"]["volume"] == round(-ref["volume"])          # effect on spend: + = cost increase
    d = tot["drivers"]
    assert abs(sum(d[k] for k in ("volume", "nmci", "direct_fx", "embedded_fx", "unexplained")) - tot["change"]) <= 5


def test_arguments_and_defaults():
    t = assistant.Tools(DS, CTX)
    assert t.get_bridge({"year": "fy25"})["quarters"] == ["FY25-Q1", "FY25-Q2", "FY25-Q3", "FY25-Q4"]
    assert t.get_bridge({"current": "Aug-26"})["base_cycle"] == "Feb-26"          # default: the cycle before
    yoy = t.get_bridge({"mode": "yoy"})
    assert yoy["comparison"] == "year on year" and "base_cycle" not in yoy
    f = t.get_bridge({"filters": {"category": ["packaging"]}})                    # case-insensitive names
    assert f["filters"] == {"category": ["Packaging"]}
    with pytest.raises(assistant.ToolError, match="Did you mean"):
        t.get_bridge({"filters": {"category": ["Packagin"]}})
    with pytest.raises(assistant.ToolError):
        t.get_bridge({"current": "Nov-25"})                                       # a snapshot is only ever a base
    with pytest.raises(assistant.ToolError):
        t.get_bridge({"filters": {"colour": ["red"]}})


def test_breakdown_and_key_detail():
    t = assistant.Tools(DS, CTX)
    b = t.get_breakdown({"by": ["category"], "top": 3})
    assert len(b["rows"]) == 3 and b["groups_in_total"] == 4
    ch = [abs(r["change"]) for r in b["rows"]]
    assert ch == sorted(ch, reverse=True)
    k = t.get_breakdown({"by": ["key"], "sort_by": "nmci", "top": 5})
    first = k["rows"][0]
    assert first["key"] and first["material"] and first["supplier"]
    d = t.get_key_detail({"key": first["key"]})
    assert d["attributes"]["material"] == first["material"]
    assert [q["quarter"] for q in d["quarters"]] == sorted((q["quarter"] for q in d["quarters"]), key=lambda x: (x[2:4], x[-1]))
    assert any(q["actual"] for q in d["quarters"]) and any(not q["actual"] for q in d["quarters"])
    with pytest.raises(assistant.ToolError):
        t.get_key_detail({"key": "NOPE"})


def test_working_as_a_buyer_limits_every_tool():
    t = assistant.Tools(DS, CTX, buyer="Buyer 99")
    assert t.get_bridge({})["filters"] == {"buyer": ["Buyer 99"]}
    assert t.get_bridge({})["result"] == "No lines match."
    assert t.get_options({})["attributes"]["buyer"] == ["Buyer 99"]


# ---------------------------------------------------------------- the chat loop, with a fake client
class FakeStream:
    def __init__(self, msg, events):
        self.msg, self.events = msg, events

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def __iter__(self):
        return iter(self.events)

    def get_final_message(self):
        return self.msg


class FakeClient:
    """Answers each model call from a script: a list of (content blocks, stop_reason)."""

    def __init__(self, script):
        self.script, self.calls = list(script), []
        self.beta = NS(messages=NS(stream=self.stream))

    def stream(self, **kw):
        self.calls.append(json.loads(json.dumps(kw["messages"], default=lambda o: o.__dict__)))
        content, stop = self.script.pop(0)
        events = []
        for b in content:
            events.append(NS(type="content_block_start", content_block=b))
            if b.type == "text":
                events.append(NS(type="text", text=b.text))
        return FakeStream(NS(content=content, stop_reason=stop), events)


def _events(r):
    return [json.loads(line[6:]) for line in r.text.split("\n") if line.startswith("data: ")]


@pytest.fixture
def fake(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test")
    holder = {}

    def use(script):
        holder["c"] = FakeClient(script)
        monkeypatch.setattr(assistant, "client_factory", lambda: holder["c"])
        return holder["c"]
    return use


def test_chat_runs_tools_then_answers_with_sources(fake):
    cite = NS(type="web_search_result_location", url="https://example.org/aluminium", title="Aluminium prices", cited_text="...")
    fc = fake([
        ([NS(type="text", text="Let me look.", citations=None),
          NS(type="tool_use", id="t1", name="get_bridge", input={})], "tool_use"),
        ([NS(type="server_tool_use", id="s1", name="web_search", input={"query": "aluminium price 2026"}),
          NS(type="text", text="Packaging rose because aluminium went up.", citations=[cite])], "end_turn"),
    ])
    r = c.post("/api/chat", json={"message": "Why did cost go down?", "context": CTX})
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    ev = _events(r)
    kinds = [e["type"] for e in ev]
    assert "status" in kinds and kinds[-1] == "done"
    assert {"type": "status", "text": "Reading the cost bridge"} in ev
    assert {"type": "status", "text": "Searched: aluminium price 2026"} in ev
    text = "".join(e["text"] for e in ev if e["type"] == "text")
    assert text == "Let me look.\n\nPackaging rose because aluminium went up."
    assert next(e for e in ev if e["type"] == "sources")["items"] == [{"url": "https://example.org/aluminium", "title": "Aluminium prices"}]
    # the tool result the model got holds the app's figures
    sent = fc.calls[1][-1]["content"][0]
    assert sent["type"] == "tool_result" and json.loads(sent["content"])["totals"]["change"]
    # the screen's context goes with the question
    assert "<app_context>" in fc.calls[0][0]["content"][0]["text"] and "Oct-26 vs base cycle Aug-26" in fc.calls[0][0]["content"][0]["text"]

    # a follow-up in the same conversation carries the history
    cid = ev[-1]["conversation"]
    fc2 = fake([([NS(type="text", text="Sure.", citations=None)], "end_turn")])
    ev2 = _events(c.post("/api/chat", json={"message": "And FY27?", "conversation": cid, "context": CTX}))
    assert ev2[-1] == {"type": "done", "conversation": cid}
    assert len(fc2.calls[0]) == 5       # question, tool call, tool result, answer, new question


def test_chat_tool_errors_go_back_to_the_model(fake):
    fc = fake([
        ([NS(type="tool_use", id="t1", name="get_bridge", input={"filters": {"category": ["Nope"]}})], "tool_use"),
        ([NS(type="text", text="No such category.", citations=None)], "end_turn"),
    ])
    ev = _events(c.post("/api/chat", json={"message": "Packaging?", "context": CTX}))
    assert ev[-1]["type"] == "done"
    res = fc.calls[1][-1]["content"][0]
    assert res["is_error"] and "Unknown category" in res["content"]


def test_chat_failure_drops_the_half_done_turn(fake):
    fake([([NS(type="tool_use", id="t1", name="get_bridge", input={})], "tool_use")])   # then the script runs out
    ev = _events(c.post("/api/chat", json={"message": "Hi", "context": CTX}))
    assert ev[-1]["type"] == "error"
    assert all(not conv["messages"] or conv["messages"][-1]["role"] == "assistant" for conv in assistant.CONVERSATIONS.values())


def test_chat_off_without_a_key(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_AUTH_TOKEN", raising=False)
    assert c.get("/api/chat").json()["enabled"] is False
    assert c.post("/api/chat", json={"message": "Hi"}).status_code == 503


def test_chat_asks_for_real_world_reasons_once(fake, monkeypatch):
    from app import assistant
    monkeypatch.setattr(assistant, "COMPANY", "Example Drinks plc")
    fc = fake([
        ([NS(type="tool_use", id="t1", name="get_bridge", input={})], "tool_use"),
        ([NS(type="tool_use", id="t2", name="get_breakdown", input={"by": ["category"]})], "tool_use"),
        ([NS(type="server_tool_use", id="s1", name="web_search", input={"query": "PET resin prices Europe 2026"}),
          NS(type="web_search_tool_result", tool_use_id="s1", content=NS(error_code="unavailable")),
          NS(type="text", text="Done.", citations=None)], "end_turn"),
    ])
    ev = _events(c.post("/api/chat", json={"message": "Why did cost go up?", "context": CTX}))
    assert ev[-1]["type"] == "done"
    first = fc.calls[1][-1]["content"]           # results of the first data call: the reminder follows them
    assert first[-1]["type"] == "text" and "search the web" in first[-1]["text"]
    second = fc.calls[2][-1]["content"]          # only once per question
    assert all(b["type"] == "tool_result" for b in second)
    ctx = fc.calls[0][0]["content"][0]["text"]
    assert "Sector: FMCG" in ctx and "Company: Example Drinks plc" in ctx
    assert {"type": "status", "text": "Web search failed (unavailable)"} in ev
