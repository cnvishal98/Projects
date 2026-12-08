"""Excel and CSV downloads, and loading Excel back in."""

import io

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook

from app import main

H = {"X-User": "Dana", "X-Role": "data"}
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


@pytest.fixture()
def client():
    c = TestClient(main.app)
    c.post("/api/reset")
    return c


def sheets(resp):
    assert resp.status_code == 200, resp.text
    assert resp.headers["content-type"].startswith(XLSX)
    return load_workbook(io.BytesIO(resp.content), read_only=True).sheetnames


def test_table_round_trip_through_excel_changes_nothing(client):
    cyc = client.get("/api/workspace").json()["cycles"]
    open_cycle = next(c["cycle"] for c in cyc if c["state"] == "buyer_input")
    r = client.get(f"/api/download/table/commodity_buyer_input?cycle={open_cycle}")
    assert sheets(r) == ["commodity_buyer_input"]
    p = client.post("/api/tables/commodity_buyer_input/preview", files={"file": ("buyer.xlsx", r.content)},
                    headers={"X-User": "Bea", "X-Role": "buyer"})
    assert p.status_code == 200, p.text
    c = p.json()["counts"]
    assert c["added"] == c["changed"] == c["removed"] == 0 and not p.json()["errors"]


def test_an_edited_excel_cell_shows_as_one_change(client):
    from openpyxl import load_workbook as lw
    r = client.get("/api/download/table/commodity_buyer_input?cycle=Oct-26")
    wb = lw(io.BytesIO(r.content))
    ws = wb.active
    col = [c.value for c in ws[1]].index("qoq") + 1
    ws.cell(ws.max_row, col).value = 0.0999
    buf = io.BytesIO()
    wb.save(buf)
    p = client.post("/api/tables/commodity_buyer_input/preview", files={"file": ("buyer.xlsx", buf.getvalue())},
                    headers={"X-User": "Bea", "X-Role": "buyer"}).json()
    assert p["counts"]["changed"] == 1 and p["counts"]["added"] == 0 and p["counts"]["removed"] == 0


def test_download_everything_loads_back_as_the_same_workspace(client):
    r = client.get("/api/download/all")
    names = sheets(r)
    assert names[0] == "About" and "keys" in names and "forecast_volume" in names
    before = client.get("/api/download/bridge?mode=coc&current=Oct-26&base=Aug-26&format=csv").content
    u = client.post("/api/upload", files={"file": ("inputs.xlsx", r.content)})
    assert u.status_code == 200, u.text
    after = client.get("/api/download/bridge?mode=coc&current=Oct-26&base=Aug-26&format=csv").content
    assert before == after


@pytest.mark.parametrize("url,first", [
    ("/api/download/results?cycle=Oct-26", "Forecast"),
    ("/api/download/bridge?mode=coc&current=Oct-26&base=Aug-26", "Summary"),
    ("/api/download/bridge?mode=yoy&current=Oct-26", "Summary"),
    ("/api/download/flags/Oct-26", "Price approvals"),
    ("/api/download/audit", "Audit log"),
])
def test_every_report_downloads_as_excel(client, url, first):
    names = sheets(client.get(url))
    assert names[0] == "About" and names[1] == first


@pytest.mark.parametrize("url", ["/api/download/table/keys?format=csv", "/api/download/results?format=csv",
                                 "/api/download/bridge?mode=qoq&current=Oct-26&format=csv", "/api/download/audit?format=csv"])
def test_csv_downloads(client, url):
    r = client.get(url)
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/csv")
    assert r.content.decode("utf-8-sig").count("\n") >= 1


def test_a_workbook_without_table_sheets_is_refused_clearly(client):
    from openpyxl import Workbook
    wb = Workbook()
    wb.active.title = "Notes"
    buf = io.BytesIO()
    wb.save(buf)
    r = client.post("/api/upload", files={"file": ("x.xlsx", buf.getvalue())})
    assert r.status_code == 400 and "named after a table" in r.json()["detail"]
