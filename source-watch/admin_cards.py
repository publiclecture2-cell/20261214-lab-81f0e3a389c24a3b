"""Local administrator routes for the card editor."""
import hashlib
import hmac
import json
import re
import secrets
import sqlite3
import time
from contextlib import closing
from http.cookies import CookieError, SimpleCookie
from mimetypes import guess_type
from pathlib import Path
from struct import unpack
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "newsroom-public" / "editor-assets"
DATA = ROOT / ".newsroom-card-data"
DATABASE = DATA / "cards.sqlite3"
API = "/api/card-admin"
ID = r"[a-f0-9-]{36}"
DECK = re.compile(rf"/decks/({ID})")
EXPORT = re.compile(rf"/exports/({ID})/({ID})")
MEDIA = re.compile(rf"/media/({ID}\.(png|jpg|webp))")
AGE = 43200
MAX_IMAGE = 8 * 1024 * 1024


def checksum(text):
    return hashlib.sha256(text.encode()).hexdigest()


def send(handler, status, body=b"", kind="application/json; charset=utf-8", **headers):
    handler.send_response(status)
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("X-Content-Type-Options", "nosniff")
    handler.send_header("Content-Type", kind)
    handler.send_header("Content-Length", str(len(body)))
    for name, value in headers.items():
        handler.send_header(name.replace("_", "-"), value)
    handler.end_headers()
    if handler.command != "HEAD":
        handler.wfile.write(body)


def respond(handler, value, status=200):
    send(handler, status, json.dumps(value, ensure_ascii=False).encode())


def read_body(handler, limit):
    size = int(handler.headers.get("Content-Length", "0"))
    if not 0 <= size <= limit:
        raise ValueError()
    return handler.rfile.read(size)


def asset(handler, name, denied=False):
    path = ASSETS / name
    if not path.is_file():
        respond(handler, {"error": "파일을 찾을 수 없습니다."}, 404)
        return
    body = path.read_bytes()
    if name == "editor.html":
        links = '<a href="/#draft-heading">기사 초안</a> <a href="/#sources-view">취재 출처</a>'
        body = body.replace(b"<!--preview-drafts-->", links.encode())
    if denied:
        body = body.replace(b"<!--login-status-->", '<p role="alert">비밀번호를 확인해 주세요.</p>'.encode())
    send(handler, 401 if denied else 200, body, guess_type(path)[0] or "application/octet-stream")


def current_session(handler, db):
    try:
        cookie = SimpleCookie(handler.headers.get("Cookie", ""))
        token = cookie["dongne_admin"].value
    except (CookieError, KeyError, ValueError):
        return None
    if not re.fullmatch(r"[a-f0-9]{64}", token):
        return None
    key = checksum(token)
    row = db.execute("SELECT 1 FROM admin_sessions WHERE token_hash=? AND expires>?", (key, int(time.time()))).fetchone()
    return key if row else None


def authenticated(handler):
    if "dongne_admin=" not in handler.headers.get("Cookie", "") or not DATABASE.is_file():
        return False
    try:
        with closing(sqlite3.connect(DATABASE)) as db:
            return current_session(handler, db) is not None
    except sqlite3.Error:
        return False


def require_session(handler):
    if handler.command not in ("GET", "HEAD") and handler.headers.get("Sec-Fetch-Site") in ("cross-site", "same-site"):
        respond(handler, {"error": "이 주소에서 요청을 다시 시도해 주세요."}, 403)
        return False
    if not authenticated(handler):
        respond(handler, {"error": "관리자 로그인이 필요합니다."}, 401)
        return False
    return True


def redirect(handler, value, age):
    secure = "; Secure" if handler.headers.get("X-Forwarded-Proto") == "https" else ""
    send(handler, 303, Location="/admin",
         Set_Cookie=f"dongne_admin={value}; Path=/; HttpOnly; SameSite=Strict; Max-Age={age}{secure}")


def image_type(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "webp"
    raise ValueError()


def files(handler, path, method):
    output, media = EXPORT.fullmatch(path), MEDIA.fullmatch(path)
    if method == "GET" and (output or media):
        file = DATA / ("images" if media else "exports")
        file = file / media[1] if media else file / output[1] / (output[2] + ".png")
        if file.is_file():
            send(handler, 200, file.read_bytes(), guess_type(file)[0] or "application/octet-stream")
        else:
            respond(handler, {"error": "파일을 찾을 수 없습니다."}, 404)
        return True
    if method == "POST" and path == "/media":
        payload = read_body(handler, MAX_IMAGE)
        identifier = str(uuid4()) + "." + image_type(payload)
        file = DATA / "images" / identifier
        result = {"id": identifier}
    elif method == "PUT" and output:
        payload = read_body(handler, MAX_IMAGE)
        if image_type(payload) != "png" or len(payload) < 24 or unpack(">II", payload[16:24]) != (1080,1350):
            raise ValueError()
        file = DATA / "exports" / output[1] / (output[2] + ".png")
        result = {"url": API + path}
    else:
        return False
    file.parent.mkdir(parents=True, exist_ok=True)
    temporary = file.with_suffix("." + secrets.token_hex(8) + ".tmp")
    try:
        temporary.write_bytes(payload)
        temporary.replace(file)
    finally:
        temporary.unlink(missing_ok=True)
    respond(handler, result, 201 if method == "POST" else 200)
    return True


def validate(deck):

    title, source, cards = deck["title"], deck["source"], deck["cards"]
    if (not isinstance(title, str) or not title.strip() or len(title) > 200 or
            not isinstance(source, str) or len(source) > 1500 or not isinstance(cards,list) or len(cards) != 4):
        raise ValueError()
    if source:
        url = urlsplit(source)
        if url.scheme not in ("http","https") or not url.hostname or url.username or url.password:
            raise ValueError()
    card_ids = set()
    for card in cards:
        card_id = card["id"]
        if not re.fullmatch(ID,card_id) or card_id in card_ids or not re.fullmatch(r"#[0-9a-fA-F]{6}",card["background"]):
            raise ValueError()
        card_ids.add(card_id)
        layers = card["layers"]
        if not isinstance(layers,list) or len(layers) > 20:
            raise ValueError()
        layer_ids = set()
        for layer in layers:
            layer_id = layer["id"]
            x, y, w, h = (layer[key] for key in ("x","y","w","h"))
            if (not re.fullmatch(ID,layer_id) or layer_id in layer_ids or
                    any(type(value) is not int for value in (x,y,w,h)) or min(x,y) < 0 or
                    min(w,h) < 32 or x+w > 1080 or y+h > 1350):
                raise ValueError()
            layer_ids.add(layer_id)
            if layer["kind"] == "image":
                if not MEDIA.fullmatch("/media/" + layer["asset"]):
                    raise ValueError()
            elif (layer["kind"] != "text" or not isinstance(layer["text"],str) or len(layer["text"]) > 1400 or
                  type(layer["size"]) is not int or not 18 <= layer["size"] <= 240 or
                  not re.fullmatch(r"#[0-9a-fA-F]{6}",layer["color"]) or
                  layer["font"] not in ("bookk","sans","mono") or layer["weight"] not in (400,700) or
                  layer["align"] not in ("left","center","right")):
                raise ValueError()
    return {"title":title,"source":source,"cards":cards}


def decks(handler, db, path, method):
    if method == "GET" and path == "/decks":
        rows = db.execute("SELECT id,title,revision FROM card_decks ORDER BY updated_at DESC")
        respond(handler, [dict(row) for row in rows])
        return
    match = DECK.fullmatch(path)
    if not match:
        respond(handler, {"error":"요청한 기능을 찾을 수 없습니다."}, 404)
        return
    identifier = match[1]
    if method == "GET":
        row = db.execute("SELECT document,revision FROM card_decks WHERE id=?", (identifier,)).fetchone()
        if row:
            respond(handler, {"id":identifier,"revision":row["revision"],**json.loads(row["document"])})
        else:
            respond(handler, {"error":"카드뉴스를 찾을 수 없습니다."}, 404)
        return
    revision = int(handler.headers.get("If-Match", "-1"))
    if revision < 0:
        raise ValueError()
    if method == "DELETE":
        with db:
            row = db.execute("DELETE FROM card_decks WHERE id=? AND revision=? RETURNING document",
                             (identifier,revision)).fetchone()
        if not row:
            respond(handler, {"error":"카드뉴스를 다시 불러온 뒤 삭제해 주세요."}, 409)
            return
        for card in json.loads(row["document"])["cards"]:
            (DATA/"exports"/identifier/(card["id"]+".png")).unlink(missing_ok=True)
        respond(handler, {"deleted":True})
        return
    if method != "PUT" or handler.headers.get_content_type() != "application/json":
        raise ValueError()
    deck = validate(json.loads(read_body(handler, 256000)))
    data = json.dumps(deck, ensure_ascii=False)
    stamp = int(time.time() * 1000)
    with db:
        if revision == 0:
            result = db.execute("INSERT OR IGNORE INTO card_decks VALUES(?,?,?,1,?)", (identifier,deck["title"],data,stamp))
        else:
            result = db.execute("UPDATE card_decks SET title=?,document=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?",
                                (deck["title"],data,stamp,identifier,revision))
    if result.rowcount:
        respond(handler, {"revision":revision+1})
    else:
        respond(handler, {"error":"다른 화면이 먼저 저장했습니다. 다시 불러온 뒤 편집해 주세요."},409)


def dispatch(handler, path):
    if path != "/admin" and not path.startswith(("/admin/", "/editor-assets/", API + "/")):
        return False
    method = handler.command
    if method not in ("GET","HEAD") and handler.headers.get("Sec-Fetch-Site") in ("cross-site","same-site"):
        respond(handler, {"error":"이 주소에서 요청을 다시 시도해 주세요."},403)
        return True
    try:
        DATA.mkdir(mode=0o700, exist_ok=True)
        with closing(sqlite3.connect(DATABASE)) as db:
            db.row_factory = sqlite3.Row
            db.executescript((ROOT/"card-admin/schema.sql").read_text())
            if method == "POST" and path == "/admin/login":
                if handler.headers.get_content_type() != "application/x-www-form-urlencoded":
                    raise ValueError()
                password = parse_qs(read_body(handler,4096).decode()).get("password", [""])[0]
                expected = (ROOT/".newsroom-admin-password").read_text().strip()
                if expected and hmac.compare_digest(checksum(password),checksum(expected)):
                    token = secrets.token_hex(32)
                    with db:
                        db.execute("DELETE FROM admin_sessions WHERE expires<=?", (int(time.time()),))
                        db.execute("INSERT INTO admin_sessions VALUES(?,?)", (checksum(token),int(time.time())+AGE))
                    redirect(handler,token,AGE)
                else:
                    asset(handler,"login.html",denied=True)
                return True
            key = current_session(handler,db)
            if path == "/admin" and method in ("GET","HEAD"):
                asset(handler, "editor.html" if key else "login.html")
            elif not key:
                respond(handler, {"error":"관리자 로그인이 필요합니다."},401)
            elif method == "POST" and path == "/admin/logout":
                with db:
                    db.execute("DELETE FROM admin_sessions WHERE token_hash=?", (key,))
                redirect(handler,"",0)
            elif method in ("GET","HEAD") and path.startswith("/editor-assets/"):
                name = path.removeprefix("/editor-assets/")
                if re.fullmatch(r"[A-Za-z0-9_-]+\.[a-z0-9]+", name):
                    asset(handler,name)
                else:
                    respond(handler, {"error":"파일을 찾을 수 없습니다."},404)
            elif path.startswith(API + "/"):
                route = path.removeprefix(API)
                if not files(handler,route,method):
                    decks(handler,db,route,method)
            else:
                respond(handler, {"error":"요청한 기능을 찾을 수 없습니다."},404)
    except (ValueError, TypeError, KeyError):
        respond(handler, {"error":"입력 내용과 파일 형식을 확인해 주세요."},400)
    except (OSError, sqlite3.Error) as error:
        handler.log_error("관리자 저장소 오류 %s", error)
        respond(handler, {"error":"관리자 저장소에 연결하지 못했습니다."},503)
    return True
